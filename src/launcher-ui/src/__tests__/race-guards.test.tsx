import { describe, expect, it, vi, beforeEach } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { App } from '@/App';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createBaseShell(overrides: Record<string, unknown> = {}) {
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
      desktop: { state: 'stopped' },
      config: {
        locale: 'zh',
        launcherTheme: 'light',
        downloadRoute: 'cnb',
        quitAfterStart: true,
        autoStartDesktop: false,
        askOnUpdate: true,
      },
    }),
    componentsList: vi.fn().mockResolvedValue({ components: [] }),
    listReleases: vi.fn().mockResolvedValue({ current: '0.3.19', releases: [] }),
    pluginForensics: vi.fn().mockResolvedValue({ plugins: [], evidence: [] }),
    scanImport: vi.fn().mockResolvedValue({
      ok: true,
      homeDir: '/Users/demo',
      sourceHome: '/Users/demo/.dsh',
      sourceHasData: true,
      sessions: [],
      skills: [],
      plugins: [],
      mcp: [],
      settings: [],
      presets: [],
    }),
    checkUpdate: vi.fn().mockResolvedValue({ status: 'current', currentVersion: '0.3.19' }),
    onTheme: vi.fn(),
    onLocale: vi.fn(),
    onShowTab: vi.fn(),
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
  return shell;
}

describe('Launcher race guards', () => {
  beforeEach(() => {
    document.documentElement.lang = 'zh-CN';
    document.documentElement.removeAttribute('data-ds-dark-theme');
    window.history.replaceState({}, '', '/');
  });

  it('ImportView discards stale scanImport responses when switching presets rapidly', async () => {
    const user = userEvent.setup();
    const dshDeferred = deferred<Record<string, unknown>>();
    const cursorDeferred = deferred<Record<string, unknown>>();
    const scanImport = vi.fn((opts: { sourcePreset?: string }) => {
      if (opts.sourcePreset === 'cursor') return cursorDeferred.promise;
      return dshDeferred.promise;
    });
    createBaseShell({ scanImport });
    render(<App />);

    await user.click(await screen.findByRole('tab', { name: '导入' }));
    await user.click(await screen.findByRole('radio', { name: /Cursor/ }));

    await act(async () => {
      cursorDeferred.resolve({
        ok: true,
        homeDir: '/Users/demo',
        sourceHome: '/Users/demo/.cursor',
        sourceHasData: true,
        sessions: [],
        skills: [{ id: 'cursor-skill', displayName: 'Cursor Skill', source: 'ide' }],
        plugins: [],
        mcp: [],
        settings: [],
        presets: [],
      });
    });

    await user.click(screen.getByRole('tab', { name: /技能/ }));
    expect(await screen.findByText('Cursor Skill')).toBeInTheDocument();

    // Now resolve the slower earlier dsh scan — must NOT overwrite Cursor results.
    await act(async () => {
      dshDeferred.resolve({
        ok: true,
        homeDir: '/Users/demo',
        sourceHome: '/Users/demo/.dsh',
        sourceHasData: true,
        sessions: [{ rel: 'ws/old', title: 'Stale DSH Chat', cwd: '/Users/demo/ws' }],
        skills: [{ id: 'dsh-skill', displayName: 'Stale DSH Skill', source: 'home' }],
        plugins: [],
        mcp: [],
        settings: [],
        presets: [],
      });
    });

    expect(screen.getByText('Cursor Skill')).toBeInTheDocument();
    expect(screen.queryByText('Stale DSH Skill')).not.toBeInTheDocument();
  });

  it('in-flight refreshStatus cannot revert theme or locale mutations', async () => {
    const user = userEvent.setup();
    const staleStatus = deferred<Record<string, unknown>>();
    let callCount = 0;
    const launcherStatus = vi.fn(() => {
      callCount += 1;
      // First call resolves normally on mount; second call (triggered on Home/focus) stays in flight.
      if (callCount === 1) {
        return Promise.resolve({
          ok: true,
          version: '0.3.19',
          launcherPackage: false,
          downloadRoute: 'cnb',
          routes: [{ id: 'cnb', label: 'CNB', detail: '国内镜像', verified: true }],
          desktop: { state: 'stopped' },
          config: {
            locale: 'zh',
            launcherTheme: 'light',
            downloadRoute: 'cnb',
            quitAfterStart: true,
            autoStartDesktop: false,
            askOnUpdate: true,
          },
        });
      }
      return staleStatus.promise;
    });
    createBaseShell({ launcherStatus });
    render(<App />);

    await screen.findByText('Wisle 桌面端');
    // Trigger an in-flight refreshStatus via window focus.
    act(() => {
      window.dispatchEvent(new Event('focus'));
    });

    await user.click(screen.getByRole('tab', { name: '设置' }));
    await user.click(await screen.findByRole('radio', { name: '深色' }));
    await user.click(screen.getByRole('radio', { name: 'English' }));

    await waitFor(() => {
      expect(document.documentElement.hasAttribute('data-ds-dark-theme')).toBe(true);
      expect(document.documentElement.lang).toBe('en');
    });

    // Resolve the stale refreshStatus returning light + zh — must be ignored.
    await act(async () => {
      staleStatus.resolve({
        ok: true,
        version: '0.3.19',
        launcherPackage: false,
        downloadRoute: 'cnb',
        routes: [{ id: 'cnb', label: 'CNB', detail: '国内镜像', verified: true }],
        desktop: { state: 'stopped' },
        config: {
          locale: 'zh',
          launcherTheme: 'light',
          downloadRoute: 'cnb',
          quitAfterStart: true,
          autoStartDesktop: false,
          askOnUpdate: true,
        },
      });
    });

    expect(document.documentElement.hasAttribute('data-ds-dark-theme')).toBe(true);
    expect(document.documentElement.lang).toBe('en');
  });

  it('saveRoute rapid A -> B failure rolls back to committed route A instead of stale initial route', async () => {
    const user = userEvent.setup();
    const saveB = deferred<{ ok: boolean; error?: string }>();
    let currentRoute = '';
    const saveLauncherConfig = vi.fn((patch: { downloadRoute?: string }) => {
      if (patch.downloadRoute === 'github') {
        currentRoute = 'github';
        return Promise.resolve({ ok: true });
      }
      if (patch.downloadRoute === 'cnb') {
        return saveB.promise;
      }
      return Promise.resolve({ ok: true });
    });
    const launcherStatus = vi.fn(() => Promise.resolve({
      ok: true,
      version: '0.3.19',
      launcherPackage: false,
      downloadRoute: currentRoute,
      routes: [
        { id: 'github', label: 'GitHub', detail: '国际线路', verified: true },
        { id: 'cnb', label: 'CNB', detail: '国内镜像', verified: true },
      ],
      desktop: { state: 'stopped' },
      config: {
        locale: 'zh',
        launcherTheme: 'light',
        downloadRoute: currentRoute,
        quitAfterStart: true,
        autoStartDesktop: false,
        askOnUpdate: true,
      },
    }));

    createBaseShell({ saveLauncherConfig, launcherStatus });
    render(<App />);

    await user.click(await screen.findByRole('tab', { name: '设置' }));
    const githubRadio = await screen.findByRole('radio', { name: 'GitHub' });
    const cnbRadio = screen.getByRole('radio', { name: 'CNB' });

    await user.click(githubRadio);
    await waitFor(() => {
      expect(githubRadio).toHaveAttribute('aria-checked', 'true');
    });

    await user.click(cnbRadio);
    expect(cnbRadio).toHaveAttribute('aria-checked', 'true');

    await act(async () => {
      saveB.resolve({ ok: false, error: 'save-refused' });
    });

    await waitFor(() => {
      expect(githubRadio).toHaveAttribute('aria-checked', 'true');
      expect(cnbRadio).toHaveAttribute('aria-checked', 'false');
    });
  });

  it('checkUpdateNow treats status=installed with latest as installed notification, not available', async () => {
    const user = userEvent.setup();
    const checkUpdate = vi.fn().mockResolvedValue({
      status: 'installed',
      latest: '0.3.20',
      hint: '已安装最新版本',
    });
    createBaseShell({ checkUpdate });
    render(<App />);

    await user.click(await screen.findByRole('button', { name: '检查更新' }));
    expect(await screen.findByText('已安装最新版本')).toBeInTheDocument();
  });
});
