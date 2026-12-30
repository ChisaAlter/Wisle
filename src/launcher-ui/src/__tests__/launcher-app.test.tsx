import { createRequire } from 'node:module';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { App } from '@/App';

const nodeRequire = createRequire(import.meta.url);
const launcherRecovery = nodeRequire('../../../shared/launcher-recovery.js') as Record<string, unknown>;
const releaseNotes = nodeRequire('../../../shared/release-notes.js') as Record<string, unknown>;

function createMockShell(overrides: Record<string, unknown> = {}) {
  const listeners = new Map<string, (payload?: unknown) => void>();
  const shell = {
    platform: 'darwin',
    getWindowState: vi.fn().mockResolvedValue({ maximized: false, fullscreen: false }),
    onWindowState: vi.fn(),
    getConfig: vi.fn().mockResolvedValue({
      locale: 'zh',
      launcherTheme: 'light',
      downloadRoute: 'cnb',
      quitAfterStart: true,
      autoStartDesktop: false,
      askOnUpdate: true,
    }),
    saveLauncherConfig: vi.fn().mockResolvedValue({ ok: true }),
    launcherStatus: vi.fn().mockResolvedValue({
      ok: true,
      version: '0.3.19',
      launcherPackage: false,
      downloadRoute: 'cnb',
      routes: [
        { id: 'cnb', label: 'CNB', detail: '国内镜像', verified: true },
        { id: 'github', label: 'GitHub', detail: '国际线路', verified: true },
      ],
      desktop: { state: 'error' },
      lastStart: { ok: false, error: 'startup failed' },
      config: {
        locale: 'zh',
        launcherTheme: 'light',
        downloadRoute: 'cnb',
        quitAfterStart: true,
        autoStartDesktop: false,
        askOnUpdate: true,
      },
      forensics: {
        plugins: [
          { name: 'broken-plugin', spec: 'npm:broken-plugin@1.0.0', suspect: true },
        ],
        evidence: [{ name: 'broken-plugin', line: 'SyntaxError: Unexpected token' }],
      },
    }),
    componentsList: vi.fn().mockResolvedValue({
      components: [
        {
          id: 'magpie',
          name: 'Magpie',
          source: 'official',
          ownership: 'external-ui-companion',
          state: 'running',
          installedVersion: '0.1.7576',
          version: '0.1.7576',
          configurable: true,
          capabilities: {
            canInstall: false,
            canStart: false,
            canStop: true,
            canOpen: true,
            canUpdate: false,
            canRollback: false,
            canUninstall: true,
          },
        },
      ],
    }),
    listReleases: vi.fn().mockResolvedValue({
      current: '0.3.19',
      installed: { version: '0.3.19', installPath: '/Applications/Wisle.app' },
      releases: [
        { tag: 'v0.3.20', version: '0.3.20', newer: true, installable: true, publishedAt: '2026-12-20', assetSize: 120_000_000, notes: 'Bug fixes' },
        { tag: 'v0.3.19', version: '0.3.19', current: true, installable: true, publishedAt: '2026-12-10', assetSize: 118_000_000, notes: 'Current' },
      ],
    }),
    pluginForensics: vi.fn().mockResolvedValue({
      plugins: [{ name: 'broken-plugin', spec: 'npm:broken-plugin@1.0.0', suspect: true }],
      evidence: [{ name: 'broken-plugin', line: 'SyntaxError: Unexpected token' }],
    }),
    scanImport: vi.fn().mockResolvedValue({
      ok: true,
      homeDir: '/Users/demo',
      sourceHome: '/Users/demo/.dsh',
      sourceHasData: true,
      sessions: [{ rel: 'ws/a', title: 'Alpha Chat', cwd: '/Users/demo/ws' }],
      skills: [],
      plugins: [],
      mcp: [],
      settings: [],
      presets: [],
    }),
    checkUpdate: vi.fn().mockResolvedValue({ status: 'current', currentVersion: '0.3.19' }),
    onTheme: vi.fn(),
    onLocale: vi.fn((cb: (l: string) => void) => { listeners.set('locale', cb as (p?: unknown) => void); }),
    onShowTab: vi.fn((cb: (p: { tab: string }) => void) => { listeners.set('showTab', cb as (p?: unknown) => void); }),
    onDesktopFailed: vi.fn(),
    onDesktopReady: vi.fn(),
    onDesktopStopped: vi.fn(),
    onLauncherHint: vi.fn(),
    onAppConfirm: vi.fn(),
    onUpdateProgress: vi.fn(),
    onImportProgress: vi.fn(),
    onComponentsProgress: vi.fn(),
    ...overrides,
  };
  (window as unknown as { shell: typeof shell }).shell = shell;
  return { shell, listeners };
}

describe('Wisle Launcher UI', () => {
  beforeEach(() => {
    document.documentElement.lang = 'zh-CN';
    document.documentElement.removeAttribute('data-ds-dark-theme');
    window.history.replaceState({}, '', '/');
  });

  it('renders 5 streamlined nav tabs and Home hero + Magpie component card', async () => {
    createMockShell();
    render(<App />);

    const tabs = await screen.findAllByRole('tab');
    expect(tabs.map((el) => el.getAttribute('data-tab'))).toEqual([
      'home',
      'components',
      'versions',
      'import',
      'settings',
    ]);

    expect(await screen.findByText('Wisle 桌面端')).toBeInTheDocument();
    expect(await screen.findByText('v0.3.19')).toBeInTheDocument();
    expect(await screen.findByText('Magpie')).toBeInTheDocument();
    expect(await screen.findByText('停用连接')).toBeInTheDocument();
    expect(await screen.findByText('打开设置')).toBeInTheDocument();
  });

  it('switches to Settings, toggles Dark theme and English locale with zero stray Chinese', async () => {
    const user = userEvent.setup();
    const { shell } = createMockShell();
    render(<App />);

    await user.click(await screen.findByRole('tab', { name: '设置' }));
    expect(await screen.findByText('外观与语言')).toBeInTheDocument();

    const darkRadio = screen.getByRole('radio', { name: '深色' });
    await user.click(darkRadio);
    await waitFor(() => {
      expect(shell.saveLauncherConfig).toHaveBeenCalledWith({ launcherTheme: 'dark' });
    });
    expect(document.documentElement.hasAttribute('data-ds-dark-theme')).toBe(true);

    const enRadio = screen.getByRole('radio', { name: 'English' });
    await user.click(enRadio);
    await waitFor(() => {
      expect(shell.saveLauncherConfig).toHaveBeenCalledWith({ locale: 'en' });
    });
    await waitFor(() => {
      expect(document.documentElement.lang).toBe('en');
    });
    expect(screen.getByRole('heading', { name: 'Settings' })).toBeInTheDocument();
    expect(screen.getByText('Maintenance & Plugin Diagnostics')).toBeInTheDocument();
  });

  it('routes onShowTab("plugins") to Settings diagnostics section', async () => {
    const { listeners } = createMockShell();
    render(<App />);

    await screen.findByText('Wisle 桌面端');
    act(() => {
      listeners.get('showTab')?.({ tab: 'plugins' });
    });

    expect(await screen.findByText('broken-plugin')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: '设置' })).toHaveAttribute('aria-selected', 'true');
  });

  it('navigates Versions and expands release details', async () => {
    const user = userEvent.setup();
    createMockShell();
    render(<App />);

    await user.click(await screen.findByRole('tab', { name: '版本' }));
    const releaseRow = await screen.findByText('v0.3.20');
    await user.click(releaseRow);

    expect(await screen.findByText('Bug fixes')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: '完整下载' }).length).toBeGreaterThanOrEqual(1);
  });

  it('navigates Import and displays grouped sessions with category counts', async () => {
    const user = userEvent.setup();
    createMockShell();
    render(<App />);

    await user.click(await screen.findByRole('tab', { name: '导入' }));
    expect(await screen.findByText('Alpha Chat')).toBeInTheDocument();
    const sessionsTab = screen.getByRole('tab', { name: /会话/ });
    expect(within(sessionsTab).getByText('1/1')).toBeInTheDocument();
  });

  it('renders English mode across Home, Components, Versions, Import, and Settings with zero CJK leaks', async () => {
    const cjk = /[\u4e00-\u9fff]/;
    const win = window as unknown as {
      launcherRecovery?: Record<string, unknown>;
      releaseNotes?: Record<string, unknown>;
    };
    win.launcherRecovery = launcherRecovery;
    win.releaseNotes = releaseNotes;
    try {
      const user = userEvent.setup();
      const bilingualNotes = '## 中文更新说明\n修复了若干问题。\n\n<details>\n<summary>English</summary>\n\nFixed several startup issues.\n</details>';
      const damageForensics = {
        desktopRuntimeDamage: true,
        orphanSuspects: [{ name: '@deepseek-ai/dsh-client-ui-settings-market', inBox: true }],
        plugins: [{ name: 'broken-plugin', spec: 'npm:broken-plugin@1.0.0', suspect: true }],
      };
      createMockShell({
        getConfig: vi.fn().mockResolvedValue({
          locale: 'en',
          launcherTheme: 'light',
          downloadRoute: 'github',
          quitAfterStart: true,
          autoStartDesktop: false,
          askOnUpdate: true,
        }),
        launcherStatus: vi.fn().mockResolvedValue({
          ok: true,
          version: '0.3.19',
          launcherPackage: false,
          downloadRoute: 'github',
          routes: [
            { id: 'cnb', label: 'CNB', detail: '国内镜像', verified: true },
            { id: 'github', label: 'GitHub', detail: 'International', verified: true },
          ],
          desktop: { state: 'error' },
          lastStart: { ok: false, error: 'startup failed' },
          config: {
            locale: 'en',
            launcherTheme: 'light',
            downloadRoute: 'github',
            quitAfterStart: true,
            autoStartDesktop: false,
            askOnUpdate: true,
          },
          forensics: {
            pluginTreeFailure: true,
            plugins: [{ name: 'dsh-tavern', spec: 'npm:dsh-tavern@1.0.0', suspect: true }],
            evidence: [{ name: 'dsh-tavern', line: 'SyntaxError: Unexpected token' }],
          },
        }),
        listReleases: vi.fn().mockResolvedValue({
          current: '0.3.19',
          installed: { version: '0.3.19', installPath: '/Applications/Wisle.app' },
          releases: [
            { tag: 'v0.3.20', version: '0.3.20', newer: true, installable: true, publishedAt: '2026-12-20', assetSize: 120_000_000, notes: bilingualNotes },
          ],
        }),
        scanImport: vi.fn().mockResolvedValue({
          ok: true,
          homeDir: '/Users/demo',
          sourceHome: '/Users/demo/.dsh',
          sourceHasData: true,
          sessions: [{ rel: 'ws/a', id: 's1', title: 'Alpha Chat', cwd: '/Users/demo/ws', mixedEncoding: true }],
          skills: [
            { id: 'sk1', displayName: 'My Skill', source: 'home', sourceCollision: ['home', 'agents'] },
            { id: 'sk2', displayName: 'Extra Skill', source: 'extra' },
          ],
          plugins: [
            { name: 'local-pkg', spec: 'file:../pkg', skipped: true, reason: 'local-spec' },
            { name: 'existing-pkg', spec: 'npm:existing@2.0.0', installedSpec: 'npm:existing@1.0.0', alreadyInstalled: true },
          ],
          mcp: [],
          settings: [],
          presets: [],
        }),
        pluginForensics: vi.fn().mockResolvedValue(damageForensics),
      });

      const { container } = render(<App />);

      // Home: guidance & verdict rendered in English with zero CJK
      expect(await screen.findByText(/Settings → Maintenance & Plugin Diagnostics/)).toBeInTheDocument();
      expect(screen.getByText(/Disable & Start Wisle/)).toBeInTheDocument();
      expect((container.textContent || '').replace('简体中文', '')).not.toMatch(cjk);
      expect(document.documentElement.lang).toBe('en');

      // Components: unique #tab-components on nav tab, #panel-components on tabpanel
      await user.click(screen.getByRole('tab', { name: 'Components' }));
      expect(document.querySelectorAll('#tab-components')).toHaveLength(1);
      expect(document.getElementById('panel-components')).toHaveAttribute('role', 'tabpanel');
      expect(screen.getByRole('tab', { name: 'Components' })).toHaveAttribute('aria-controls', 'panel-components');
      expect((container.textContent || '').replace('简体中文', '')).not.toMatch(cjk);

      // Versions: bilingual release notes pick English section
      await user.click(screen.getByRole('tab', { name: 'Versions' }));
      await user.click(await screen.findByText('v0.3.20'));
      expect(await screen.findByText('Fixed several startup issues.')).toBeInTheDocument();
      expect((container.textContent || '').replace('简体中文', '')).not.toMatch(cjk);

      // Import: localized session/skill/plugin metadata, zero raw keys, zero CJK
      await user.click(screen.getByRole('tab', { name: 'Import' }));
      expect(await screen.findByText(/Encoding issue/)).toBeInTheDocument();
      await user.click(screen.getByRole('tab', { name: /Skills/ }));
      expect(await screen.findByText(/Official skills/)).toBeInTheDocument();
      expect(screen.getByText(/Conflicts with User skills/)).toBeInTheDocument();
      expect(screen.getByText('Extra folder')).toBeInTheDocument();
      await user.click(screen.getByRole('tab', { name: /Plugins/ }));
      expect(await screen.findByText('Local spec')).toBeInTheDocument();
      expect(screen.getByText(/Desktop: npm:existing@1.0.0/)).toBeInTheDocument();
      expect((container.textContent || '').replace('简体中文', '')).not.toMatch(cjk);

      // Remote host pairing approvals use the same English locale contract.
      // The launcher test does not mount this client-owned panel, so assert the
      // catalog entries directly and keep the live integration coverage there.
      const { en: pairingEn, zh: pairingZh } = await import(
        '../../../../vendor/deepseek-harness/packages/client/remote-connection/src/client/pairing-locales'
      );
      expect(pairingEn['pairing.title']).toBe('Pairing requests');
      expect(Object.values(pairingEn).join(' ')).not.toMatch(cjk);
      expect(Object.values(pairingZh).join(' ')).toMatch(cjk);

      // Settings copy remains English; the native language name is intentionally Chinese.
      await user.click(screen.getByRole('tab', { name: 'Settings' }));
      expect(await screen.findByText(/Built-in desktop components are damaged/)).toBeInTheDocument();
      expect((container.textContent || '').replace('简体中文', '')).not.toMatch(cjk);
    } finally {
      delete win.launcherRecovery;
      delete win.releaseNotes;
    }
  });
});
