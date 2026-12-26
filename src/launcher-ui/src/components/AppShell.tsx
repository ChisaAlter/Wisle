import { useEffect, useState } from 'react';
import {
  Blocks,
  Check,
  ChevronDown,
  Download,
  Globe,
  Home,
  Layers,
  Minus,
  Maximize,
  Minimize,
  Settings,
  X,
} from 'kubai-icons-react/line';
import { cn } from '@/lib/utils';
import { useI18n } from '@/i18n';
import { useLauncher } from '@/lib/use-launcher';
import type { RouteInfo, TabId } from '@/lib/shell-api';
import { Badge } from '@/components/ui/badge';
import { Menu, MenuContent, MenuItem, MenuTrigger } from '@/components/ui/menu';

const NAV_ITEMS: ReadonlyArray<{
  id: TabId;
  labelKey: 'nav.home' | 'nav.components' | 'nav.versions' | 'nav.import' | 'nav.settings';
  Icon: typeof Home;
}> = [
  { id: 'home', labelKey: 'nav.home', Icon: Home },
  { id: 'components', labelKey: 'nav.components', Icon: Blocks },
  { id: 'versions', labelKey: 'nav.versions', Icon: Layers },
  { id: 'import', labelKey: 'nav.import', Icon: Download },
  { id: 'settings', labelKey: 'nav.settings', Icon: Settings },
];

function routeDetailText(route: RouteInfo, t: ReturnType<typeof useI18n>['t']): string {
  if (route.id === 'github') return t('route.github.detail');
  if (route.id === 'cnb') return t('route.cnb.detail');
  return route.detail || '';
}

function WindowControls() {
  const { shell } = useLauncher();
  const { t } = useI18n();
  const platform = shell?.platform ?? document.documentElement.dataset.platform;
  const [maximized, setMaximized] = useState(false);

  useEffect(() => {
    if (!shell) return;
    let alive = true;
    const apply = (state?: { maximized?: boolean; fullscreen?: boolean }) => {
      if (!alive || !state) return;
      setMaximized(Boolean(state.maximized));
      document.documentElement.toggleAttribute('data-window-maximized', Boolean(state.maximized));
      document.documentElement.toggleAttribute('data-fullscreen', Boolean(state.fullscreen));
    };
    void shell.getWindowState?.().then(apply).catch(() => {});
    const unsub = shell.onWindowState?.(apply);
    return () => {
      alive = false;
      if (typeof unsub === 'function') unsub();
    };
  }, [shell]);

  if (platform === 'darwin') return null;

  return (
    <div className="launcher-no-drag fixed top-0 right-0 z-30 flex h-[var(--caption-h)] items-center gap-1 px-2">
      <button
        type="button"
        data-act="minimize"
        aria-label={t('wc.minimize')}
        onClick={() => void shell?.windowAction?.('minimize')}
        className="inline-flex h-7 w-7 items-center justify-center rounded-[var(--radius-control)] text-[var(--ink-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
      >
        <Minus size={14} strokeWidth={1.75} trigger="none" aria-hidden="true" />
      </button>
      <button
        type="button"
        data-act="maximize"
        aria-label={maximized ? t('wc.restore') : t('wc.maximize')}
        onClick={() => void shell?.windowAction?.('maximize')}
        className="inline-flex h-7 w-7 items-center justify-center rounded-[var(--radius-control)] text-[var(--ink-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
      >
        {maximized ? (
          <Minimize size={13} strokeWidth={1.75} trigger="none" aria-hidden="true" />
        ) : (
          <Maximize size={13} strokeWidth={1.75} trigger="none" aria-hidden="true" />
        )}
      </button>
      <button
        type="button"
        data-act="close"
        aria-label={t('wc.close')}
        onClick={() => void shell?.windowAction?.('close')}
        className="inline-flex h-7 w-7 items-center justify-center rounded-[var(--radius-control)] text-[var(--ink-secondary)] transition-colors hover:bg-[var(--bg-hover-danger)] hover:text-[var(--danger)]"
      >
        <X size={14} strokeWidth={1.75} trigger="none" aria-hidden="true" />
      </button>
    </div>
  );
}

export function AppShell({ children }: { children: React.ReactNode }) {
  const { t } = useI18n();
  const { activeTab, setActiveTab, status, componentsBadgeCount, saveRoute, shell } = useLauncher();

  const platform = shell?.platform ?? document.documentElement.dataset.platform;
  const routes = Array.isArray(status?.routes) ? status.routes : [];
  const currentRouteId = status?.downloadRoute || '';
  const currentRoute = routes.find((r) => r.id === currentRouteId);
  const currentRouteLabel = currentRoute?.label || currentRouteId || t('route.unselected');

  useEffect(() => {
    const syncHairline = () => {
      const dpr = window.devicePixelRatio || 1;
      document.documentElement.style.setProperty('--dsh-window-hairline', `${1 / dpr}px`);
    };
    syncHairline();
    window.addEventListener('resize', syncHairline);
    return () => window.removeEventListener('resize', syncHairline);
  }, []);

  const handleNavKeyDown = (event: React.KeyboardEvent<HTMLElement>) => {
    const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (index === -1) return;
    let next = -1;
    if (event.key === 'ArrowDown') next = (index + 1) % buttons.length;
    else if (event.key === 'ArrowUp') next = (index - 1 + buttons.length) % buttons.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = buttons.length - 1;
    if (next !== -1) {
      event.preventDefault();
      buttons[next]?.focus();
    }
  };

  return (
    <div className="launcher-shell">
      {/* Draggable caption strip */}
      <div
        aria-hidden="true"
        className={cn(
          'launcher-drag fixed top-0 z-10 h-[var(--caption-h)]',
          platform === 'darwin' ? 'left-[84px] right-0' : 'left-0 right-[120px]',
        )}
      />
      <WindowControls />

      {/* Left Sidebar Rail — 4px spacing scale, uniform 12px padding */}
      <aside className="flex w-[var(--rail-width)] shrink-0 flex-col gap-4 border-r border-[var(--border-subtle)] bg-[var(--bg-sidebar)] p-3">
        <div
          className={cn(
            'launcher-drag flex items-center gap-2.5 px-2',
            platform === 'darwin' ? 'pt-9' : 'pt-2',
          )}
        >
          <img
            src="../../assets/whale-head.png"
            alt=""
            width={32}
            height={32}
            className="h-8 w-8 shrink-0 object-contain"
          />
          <div className="flex min-w-0 flex-col justify-center">
            <span className="text-[16px] font-bold leading-5 tracking-[-0.03em] text-[var(--ink-primary)]">
              W<span className="text-[var(--accent)]">isle</span>
            </span>
            <span className="text-[10px] font-semibold leading-3 tracking-[0.12em] text-[var(--ink-tertiary)]">
              {t('brand.role')}
            </span>
          </div>
        </div>

        <nav
          role="tablist"
          aria-orientation="vertical"
          aria-label={t('nav.label')}
          onKeyDown={handleNavKeyDown}
          className="launcher-no-drag flex flex-1 flex-col gap-1"
        >
          {NAV_ITEMS.map(({ id, labelKey, Icon }) => {
            const active = activeTab === id;
            const showBadge = id === 'components' && componentsBadgeCount > 0;
            return (
              <button
                key={id}
                id={`tab-${id}`}
                type="button"
                role="tab"
                data-slot="nav-item"
                data-tab={id}
                aria-selected={active}
                aria-controls={`panel-${id}`}
                tabIndex={active ? 0 : -1}
                onClick={() => setActiveTab(id)}
                className={cn(
                  'group flex h-9 w-full items-center gap-2.5 rounded-[var(--radius-inset)] px-3 py-2 text-left text-[13px] leading-5',
                  'transition-[background-color,color,box-shadow] duration-[150ms] ease-[var(--ease-spring)]',
                  active
                    ? 'bg-[var(--bg-nav-active)] font-medium text-[var(--ink-primary)] shadow-[var(--nav-active-shadow)]'
                    : 'font-normal text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]',
                )}
              >
                <Icon
                  size={16}
                  strokeWidth={active ? 2 : 1.75}
                  trigger="auto"
                  className={cn('shrink-0', active ? 'text-[var(--ink-primary)]' : 'text-[var(--ink-tertiary)] group-hover:text-[var(--ink-primary)]')}
                  aria-hidden="true"
                />
                <span className="truncate">{t(labelKey)}</span>
                {showBadge ? (
                  <span
                    id="tab-badge-components"
                    data-shape="round"
                    className="ml-auto inline-flex min-w-[20px] items-center justify-center rounded-full bg-[var(--accent)] px-1.5 text-[11px] font-semibold leading-4 text-[var(--ink-on-accent)] tabular-nums"
                  >
                    {componentsBadgeCount}
                  </span>
                ) : null}
              </button>
            );
          })}
        </nav>

        {/* Footer Route Switcher */}
        <div className="launcher-no-drag border-t border-[var(--border-subtle)] pt-3">
          <Menu>
            <MenuTrigger
              id="rail-route-btn"
              title={t('route.switchTitle')}
              aria-label={t('route.switchTitle')}
              data-slot="route-trigger"
              className={cn(
                'flex h-8 w-full items-center gap-2 rounded-[var(--radius-control)] px-2.5 py-1.5 text-[12px] leading-4 text-[var(--ink-secondary)]',
                'transition-colors duration-[120ms] ease-[var(--ease-standard)]',
                'hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]',
                'data-[popup-open]:bg-[var(--bg-active)] data-[popup-open]:text-[var(--ink-primary)]',
              )}
            >
              <Globe size={14} strokeWidth={1.75} trigger="auto" className="shrink-0 text-[var(--ink-tertiary)]" aria-hidden="true" />
              <span className="shrink-0 whitespace-nowrap">{t('route.shortLabel')}</span>
              <span id="rail-route" className="min-w-0 truncate font-medium text-[var(--ink-primary)]">
                {currentRouteLabel}
              </span>
              <ChevronDown size={13} strokeWidth={1.75} trigger="none" className="ml-auto shrink-0 text-[var(--ink-tertiary)]" aria-hidden="true" />
            </MenuTrigger>
            <MenuContent side="top" align="start" sideOffset={8} className="w-[236px]">
              {routes.map((route) => {
                const selected = route.id === currentRouteId;
                const disabled = !route.verified;
                return (
                  <MenuItem
                    key={route.id}
                    disabled={disabled}
                    onClick={() => { if (!disabled) void saveRoute(route.id); }}
                    className="items-start py-2"
                  >
                    <span className="mt-0.5 inline-flex w-3.5 shrink-0 justify-center text-[var(--accent)]">
                      {selected ? <Check size={13} strokeWidth={2.5} trigger="none" aria-hidden="true" /> : null}
                    </span>
                    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <span className="flex items-center gap-1.5 text-[12px] font-medium text-[var(--ink-primary)]">
                        {route.label || route.id}
                        {disabled ? <Badge variant="warning">{t('route.disabled')}</Badge> : null}
                      </span>
                      <span className="text-[11px] leading-4 text-[var(--ink-tertiary)]">
                        {routeDetailText(route, t)}{disabled ? t('route.unverifiedDesc') : ''}
                      </span>
                    </span>
                  </MenuItem>
                );
              })}
            </MenuContent>
          </Menu>
        </div>
      </aside>

      {/* Main Content Stage */}
      <main className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto px-6 pb-8 pt-8">
        <h1 className="sr-only">{t('doc.heading')}</h1>
        <div className={cn('mx-auto flex w-full flex-col', activeTab === 'import' ? 'min-h-full max-w-[920px] flex-1' : 'max-w-[820px]')}>
          {children}
        </div>
      </main>
    </div>
  );
}
