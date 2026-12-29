window.__ModuleLoader__.load({
  id: 'dsh-continuous-mode',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useCallback, useEffect, useRef, useState } = React;

    const STYLE_ID = 'dsh-continuous-mode-style';
    const STATUS_EVENT = 'dsh-continuous-mode:status';
    const POLL_INTERVAL_MS = 3000;
    const HIDDEN_POLL_INTERVAL_MS = 5000;

    const COPY = {
      zh: {
        label: '持续模式',
        aria: '持续模式开关',
        triggerWork: '∞ 持续',
        triggerAudit: '∞ 复核',
        requestError: '无法切换持续模式，请重试。',
      },
      en: {
        label: 'Continuous',
        aria: 'Continuous mode toggle',
        triggerWork: '∞ Continuous',
        triggerAudit: '∞ Review',
        requestError: 'Couldn’t switch Continuous mode. Try again.',
      },
    };

    function language() {
      const lang = (
        (typeof document !== 'undefined' && document.documentElement?.lang)
        || (typeof navigator !== 'undefined' && navigator.language)
        || 'zh'
      ).toLowerCase();
      return lang.startsWith('zh') ? COPY.zh : COPY.en;
    }

    function requestUrl(sessionId) {
      return `/continuous-mode/api-v2/status?sessionId=${encodeURIComponent(sessionId)}`;
    }

    function broadcastStatus(sessionId, state) {
      if (typeof window === 'undefined' || typeof CustomEvent !== 'function') return;
      try {
        window.dispatchEvent(new CustomEvent(STATUS_EVENT, {
          detail: {
            sessionId,
            enabled: state?.enabled === true,
            phase: state?.phase === 'audit' ? 'audit' : 'work',
          },
        }));
      } catch {
        /* ignore CustomEvent dispatch errors in restricted realms */
      }
    }

    function ensureStyle() {
      if (typeof document === 'undefined' || !document.head) return;
      let style = document.getElementById(STYLE_ID);
      if (!style) {
        style = document.createElement('style');
        style.id = STYLE_ID;
        document.head.appendChild(style);
      }
      style.textContent = `
.dsh-cm-row{
  display:flex;
  align-items:center;
  justify-content:space-between;
  gap:8px;
  box-sizing:border-box;
  width:100%;
  height:34px;
  padding:0 8px 1px;
  margin:0;
  border:0;
  border-radius:var(--dsw-radius-md,8px);
  background:transparent;
  color:var(--dsw-alias-label-primary,#14161a);
  font-family:inherit;
  font-size:13px;
  font-weight:400;
  line-height:20px;
  text-align:start;
  cursor:pointer;
  transition:background-color 120ms ease;
}
.dsh-cm-row:disabled{
  opacity:.5;
  cursor:default;
}
.dsh-cm-row:focus-visible{
  outline:none;
  background:var(--dsw-alias-interactive-bg-hover,rgba(38,49,72,.06));
}
@media (hover:hover){
  .dsh-cm-row:not(:disabled):hover{
    background:var(--dsw-alias-interactive-bg-hover,rgba(38,49,72,.06));
  }
}
.dsh-cm-row__left{
  display:inline-flex;
  align-items:center;
  gap:6px;
  min-width:0;
  flex:1;
}
.dsh-cm-row__icon{
  width:14px;
  height:14px;
  flex:none;
  color:var(--dsw-alias-label-secondary,#424957);
  transition:color 140ms ease;
}
.dsh-cm-row[aria-checked="true"] .dsh-cm-row__icon{
  color:var(--dsw-alias-state-business-primary,#2f6bff);
}
.dsh-cm-row__label{
  min-width:0;
  overflow:hidden;
  text-overflow:ellipsis;
  white-space:nowrap;
}
.dsh-cm-switch{
  position:relative;
  display:inline-flex;
  align-items:center;
  box-sizing:border-box;
  width:30px;
  height:17px;
  padding:2px;
  border-radius:999px;
  flex:none;
  background:var(--dsw-alias-switch-track,rgba(20,22,26,.18));
  transition:background-color 160ms var(--ds-ease-spring-smooth,cubic-bezier(.22,1,.36,1));
}
.dsh-cm-row[aria-checked="true"] .dsh-cm-switch{
  background:var(--dsw-alias-switch-track-checked,#14161a);
}
.dsh-cm-switch__thumb{
  width:13px;
  height:13px;
  border-radius:50%;
  background:var(--dsw-alias-switch-thumb,#ffffff);
  box-shadow:0 1px 2px rgba(0,0,0,.22);
  transition:transform 160ms var(--ds-ease-spring-smooth,cubic-bezier(.22,1,.36,1)),background-color 160ms ease;
}
.dsh-cm-row[aria-checked="true"] .dsh-cm-switch__thumb{
  transform:translateX(13px);
  background:var(--dsw-alias-switch-thumb-checked,#ffffff);
}
.dsh-cm-model-label{
  display:inline-flex;
  align-items:center;
  gap:5px;
  min-width:0;
}
.dsh-cm-model-label__name{
  overflow:hidden;
  text-overflow:ellipsis;
  white-space:nowrap;
}
.dsh-cm-model-badge{
  display:inline-flex;
  align-items:center;
  height:18px;
  padding:0 5px 1px;
  border-radius:5px;
  font-size:11px;
  font-weight:500;
  line-height:1;
  flex:none;
  background:var(--dsw-alias-interactive-bg-hover,rgba(38,49,72,.06));
  color:var(--dsw-alias-label-secondary,#424957);
}
.dsh-cm-trigger-mode{
  display:inline-flex;
  align-items:center;
  gap:3px;
  height:18px;
  padding:0 5px 1px;
  border-radius:5px;
  flex:none;
  background:var(--dsh-accent-soft,rgba(47,107,255,.10));
  color:var(--dsw-alias-state-business-primary,#2f6bff);
  font-size:11px;
  font-weight:500;
  line-height:1;
  white-space:nowrap;
}
.dsh-cm-trigger-mode[data-continuous-phase="audit"]{
  background:var(--dsw-alias-state-done-bg,#f3eefe);
  color:var(--dsw-alias-state-done-primary,#6d28d9);
}
html[data-dsh-theme] body[data-ds-dark-theme] .dsh-cm-switch,
body[data-ds-dark-theme] .dsh-cm-switch{
  background:var(--dsw-alias-switch-track,rgba(255,255,255,.20));
}
html[data-dsh-theme] body[data-ds-dark-theme] .dsh-cm-row[aria-checked="true"] .dsh-cm-switch,
body[data-ds-dark-theme] .dsh-cm-row[aria-checked="true"] .dsh-cm-switch{
  background:var(--dsw-alias-switch-track-checked,#f4f6fa);
}
html[data-dsh-theme] body[data-ds-dark-theme] .dsh-cm-switch__thumb,
body[data-ds-dark-theme] .dsh-cm-switch__thumb{
  background:var(--dsw-alias-switch-thumb,#8890a0);
}
html[data-dsh-theme] body[data-ds-dark-theme] .dsh-cm-row[aria-checked="true"] .dsh-cm-switch__thumb,
body[data-ds-dark-theme] .dsh-cm-row[aria-checked="true"] .dsh-cm-switch__thumb{
  background:var(--dsw-alias-switch-thumb-checked,#111215);
}
@media (prefers-reduced-motion:reduce){
  .dsh-cm-row,
  .dsh-cm-row__icon,
  .dsh-cm-switch,
  .dsh-cm-switch__thumb{
    transition:none;
  }
}
`;
    }

    function badgeText(value) {
      if (typeof value === 'string') return value;
      if (!value || typeof value !== 'object') return '';
      const lang = language() === COPY.zh ? 'zh' : 'en';
      if (lang === 'zh') {
        const text = value.zh ?? value['zh-cn'] ?? value['zh-hans'] ?? value['zh-tw'] ?? value.en;
        return typeof text === 'string' ? text : '';
      }
      return typeof value.en === 'string' ? value.en : '';
    }

    function ModelBadge({ badge }) {
      const text = badgeText(badge?.text);
      if (!text) return null;
      return h('span', {
        className: 'dsh-cm-model-badge',
        'data-tone': badge?.tone || 'neutral',
      }, text);
    }

    function InfinityIcon() {
      return h(
        'svg',
        {
          className: 'dsh-cm-row__icon',
          viewBox: '0 0 24 24',
          fill: 'none',
          'aria-hidden': true,
          focusable: 'false',
        },
        h('path', {
          d: 'M12 12c-2-2.67-4-4-6-4a4 4 0 1 0 0 8c2 0 4-1.33 6-4Zm0 0c2 2.67 4 4 6 4a4 4 0 0 0 0-8c-2 0-4 1.33-6 4Z',
          stroke: 'currentColor',
          strokeWidth: '1.9',
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        }),
      );
    }

    function useSessionContinuousStatus(sessionId, { poll = true } = {}) {
      const [live, setLive] = useState(null);
      useEffect(() => {
        if (!sessionId) {
          setLive(null);
          return undefined;
        }
        let active = true;
        let timer;
        const apply = (next) => {
          if (!active) return;
          setLive((prev) => (
            prev && prev.enabled === next.enabled && prev.phase === next.phase ? prev : next
          ));
        };
        const onStatus = (event) => {
          const detail = event?.detail;
          if (!detail || detail.sessionId !== sessionId) return;
          apply({
            enabled: detail.enabled === true,
            phase: detail.phase === 'audit' ? 'audit' : 'work',
          });
        };
        const fetchOnce = async () => {
          if (!active) return;
          if (poll && typeof document !== 'undefined' && document.hidden) {
            timer = setTimeout(fetchOnce, HIDDEN_POLL_INTERVAL_MS);
            return;
          }
          try {
            const response = await fetch(requestUrl(sessionId), {
              method: 'GET',
              cache: 'no-store',
              credentials: 'same-origin',
            });
            const payload = await response.json().catch(() => null);
            if (response.ok && payload?.ok) {
              apply({
                enabled: payload.state?.enabled === true,
                phase: payload.state?.phase === 'audit' ? 'audit' : 'work',
              });
            }
          } catch {
            /* keep prior state on transient poll error */
          } finally {
            if (active && poll) timer = setTimeout(fetchOnce, POLL_INTERVAL_MS);
          }
        };
        if (typeof window !== 'undefined') window.addEventListener(STATUS_EVENT, onStatus);
        void fetchOnce();
        return () => {
          active = false;
          clearTimeout(timer);
          if (typeof window !== 'undefined') window.removeEventListener(STATUS_EVENT, onStatus);
        };
      }, [sessionId, poll]);
      return [live, setLive];
    }

    function TriggerModelLabel({ model, sessionId }) {
      const [live] = useSessionContinuousStatus(sessionId, { poll: true });
      const badge = model?.badge ? h(ModelBadge, { key: 'badge', badge: model.badge }) : null;
      const marker = live?.enabled
        ? h('span', {
          key: 'mode',
          className: 'dsh-cm-trigger-mode',
          'data-continuous-phase': live.phase,
        }, language()[live.phase === 'audit' ? 'triggerAudit' : 'triggerWork'])
        : null;
      return h(
        'span',
        { className: 'dsh-cm-model-label' },
        badge,
        h('span', { key: 'name', className: 'dsh-cm-model-label__name' }, model?.name ?? ''),
        marker,
      );
    }

    function ContinuousModelLabel(props) {
      if (props.placement === 'trigger' && props.sessionId) {
        return h(TriggerModelLabel, { model: props.model, sessionId: props.sessionId });
      }
      const badge = props.model?.badge ? h(ModelBadge, { key: 'badge', badge: props.model.badge }) : null;
      return h(
        'span',
        { className: 'dsh-cm-model-label' },
        h('span', { key: 'name', className: 'dsh-cm-model-label__name' }, props.model?.name ?? ''),
        props.placement === 'trigger' ? null : badge,
      );
    }

    async function postToggleRequest(sessionId, enabled) {
      const response = await fetch('/continuous-mode/api-v2/toggle', {
        method: 'POST',
        cache: 'no-store',
        credentials: 'same-origin',
        headers: {
          'content-type': 'application/json',
          'x-continuous-mode': 'toggle',
        },
        body: JSON.stringify({ sessionId, enabled }),
      });
      const payload = await response.json().catch(() => null);
      if (!response.ok || !payload?.ok) {
        throw new Error(payload?.error || `${language().requestError} (${response.status})`);
      }
      return payload.state;
    }

    function ContinuousMenuSwitchRow(props) {
      const sessionId = props.sessionId;
      const locked = props.locked === true || props.disabled === true;
      const [live, setLive] = useSessionContinuousStatus(sessionId, { poll: false });
      const [pending, setPending] = useState(false);
      const pendingRef = useRef(false);
      const aliveRef = useRef(true);

      useEffect(() => {
        aliveRef.current = true;
        return () => { aliveRef.current = false; };
      }, []);

      const enabled = live?.enabled === true;
      const onToggle = useCallback(async () => {
        if (!sessionId || locked || pendingRef.current) return;
        const nextEnabled = !enabled;
        const prev = live;
        pendingRef.current = true;
        setPending(true);
        setLive({ enabled: nextEnabled, phase: prev?.phase === 'audit' ? 'audit' : 'work' });
        try {
          const nextState = await postToggleRequest(sessionId, nextEnabled);
          const next = {
            enabled: nextState?.enabled === true,
            phase: nextState?.phase === 'audit' ? 'audit' : 'work',
          };
          if (aliveRef.current) setLive(next);
          broadcastStatus(sessionId, nextState);
        } catch (error) {
          if (aliveRef.current) setLive(prev);
          props.reportFailure?.(String(error?.message || error || language().requestError));
        } finally {
          pendingRef.current = false;
          if (aliveRef.current) setPending(false);
        }
      }, [sessionId, locked, enabled, live, props.reportFailure, setLive]);

      if (!sessionId) return null;
      const copy = language();
      return h(
        'button',
        {
          type: 'button',
          role: 'switch',
          className: 'dsh-cm-row',
          'aria-checked': enabled ? 'true' : 'false',
          'aria-label': copy.aria,
          'aria-busy': pending ? 'true' : undefined,
          'data-continuous-mode': enabled ? 'on' : 'off',
          'data-continuous-phase': enabled ? (live?.phase === 'audit' ? 'audit' : 'work') : 'off',
          disabled: locked || pending,
          onClick: () => { void onToggle(); },
        },
        h(
          'span',
          { className: 'dsh-cm-row__left' },
          h(InfinityIcon, null),
          h('span', { className: 'dsh-cm-row__label' }, copy.label),
        ),
        h(
          'span',
          { className: 'dsh-cm-switch', 'aria-hidden': true },
          h('span', { className: 'dsh-cm-switch__thumb' }),
        ),
      );
    }

    function ContinuousMenuOption(props) {
      const addressedChild = typeof props.useSession === 'function'
        ? props.useSession((snapshot) => snapshot?.subagent !== null && snapshot?.subagent !== undefined)
        : false;
      const listedChild = typeof props.useSessions === 'function'
        ? props.useSessions((state) => state?.byId?.[props.sessionId]?.origin === 'subagent')
        : false;
      if (addressedChild || listedChild) return null;
      return h(ContinuousMenuSwitchRow, props);
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ensureStyle();
        ctx.slots.inject('conversation.input.model.options', () => ctx.slots.register({
          name: 'conversation.input.model.options',
          id: 'dsh-continuous-mode',
          order: 20,
        }, ContinuousMenuOption));
        ctx.slots.inject('conversation.input.model.label', () => ctx.slots.register({
          name: 'conversation.input.model.label',
          id: 'dsh-continuous-mode',
          order: 12,
        }, ContinuousModelLabel));
      },
    };
  },
});
