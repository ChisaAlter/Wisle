import { createRequire } from 'node:module';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { App } from '@/App';

const nodeRequire = createRequire(import.meta.url);
const launcherRecovery = nodeRequire('../../../shared/launcher-recovery.js') as Record<string, unknown>;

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

  it('saveRoute ignores out-of-order stale A resolving after B started when B fails', async () => {
    const user = userEvent.setup();
    const saveA = deferred<{ ok: boolean; error?: string }>();
    const saveB = deferred<{ ok: boolean; error?: string }>();
    const saveLauncherConfig = vi.fn((patch: { downloadRoute?: string }) => {
      if (patch.downloadRoute === 'alpha') return saveA.promise;
      if (patch.downloadRoute === 'github') return saveB.promise;
      return Promise.resolve({ ok: true });
    });
    const launcherStatus = vi.fn(() => Promise.resolve({
      ok: true,
      version: '0.3.19',
      launcherPackage: false,
      downloadRoute: 'cnb',
      routes: [
        { id: 'cnb', label: 'CNB', detail: '国内镜像', verified: true },
        { id: 'alpha', label: 'Alpha', detail: '测试线路', verified: true },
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
    }));

    createBaseShell({ saveLauncherConfig, launcherStatus });
    render(<App />);

    await user.click(await screen.findByRole('tab', { name: '设置' }));
    const cnbRadio = await screen.findByRole('radio', { name: 'CNB' });
    const alphaRadio = screen.getByRole('radio', { name: 'Alpha' });
    const githubRadio = screen.getByRole('radio', { name: 'GitHub' });

    expect(cnbRadio).toHaveAttribute('aria-checked', 'true');

    await user.click(alphaRadio);
    await user.click(githubRadio);
    expect(githubRadio).toHaveAttribute('aria-checked', 'true');

    // Out-of-order: earlier A resolves ok while newer B is still in flight.
    // Must NOT overwrite lastCommittedRouteRef to 'alpha'.
    await act(async () => {
      saveA.resolve({ ok: true });
    });
    expect(githubRadio).toHaveAttribute('aria-checked', 'true');

    // Newer B fails — rollback must land on initial committed route 'cnb', not stale 'alpha'.
    await act(async () => {
      saveB.resolve({ ok: false, error: 'save-refused' });
    });

    await waitFor(() => {
      expect(cnbRadio).toHaveAttribute('aria-checked', 'true');
      expect(alphaRadio).toHaveAttribute('aria-checked', 'false');
      expect(githubRadio).toHaveAttribute('aria-checked', 'false');
    });
  });

  it('saveRoute ignores out-of-order stale A resolving after B committed on subsequent failure', async () => {
    const user = userEvent.setup();
    const saveA = deferred<{ ok: boolean; error?: string }>();
    const saveC = deferred<{ ok: boolean; error?: string }>();
    let currentRoute = 'cnb';
    const saveLauncherConfig = vi.fn((patch: { downloadRoute?: string }) => {
      if (patch.downloadRoute === 'alpha') return saveA.promise;
      if (patch.downloadRoute === 'github') {
        currentRoute = 'github';
        return Promise.resolve({ ok: true });
      }
      if (patch.downloadRoute === 'cnb') return saveC.promise;
      return Promise.resolve({ ok: true });
    });
    const launcherStatus = vi.fn(() => Promise.resolve({
      ok: true,
      version: '0.3.19',
      launcherPackage: false,
      downloadRoute: currentRoute,
      routes: [
        { id: 'cnb', label: 'CNB', detail: '国内镜像', verified: true },
        { id: 'alpha', label: 'Alpha', detail: '测试线路', verified: true },
        { id: 'github', label: 'GitHub', detail: '国际线路', verified: true },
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
    const cnbRadio = await screen.findByRole('radio', { name: 'CNB' });
    const alphaRadio = screen.getByRole('radio', { name: 'Alpha' });
    const githubRadio = screen.getByRole('radio', { name: 'GitHub' });

    await user.click(alphaRadio);
    await user.click(githubRadio);
    await waitFor(() => {
      expect(githubRadio).toHaveAttribute('aria-checked', 'true');
    });

    // Stale A resolves late after B already committed — must NOT revert lastCommittedRouteRef.
    const statusCallsBeforeStaleA = launcherStatus.mock.calls.length;
    await act(async () => {
      saveA.resolve({ ok: true });
    });
    expect(launcherStatus.mock.calls.length).toBe(statusCallsBeforeStaleA);

    // Subsequent C fails — must roll back to committed B ('github'), not stale A ('alpha').
    await user.click(cnbRadio);
    await act(async () => {
      saveC.resolve({ ok: false, error: 'save-refused' });
    });

    await waitFor(() => {
      expect(githubRadio).toHaveAttribute('aria-checked', 'true');
      expect(alphaRadio).toHaveAttribute('aria-checked', 'false');
      expect(cnbRadio).toHaveAttribute('aria-checked', 'false');
    });
  });

  it('saveRoute recovers after refusal and allows retrying the same route', async () => {
    const user = userEvent.setup();
    let githubAttempts = 0;
    let currentRoute = 'cnb';
    const saveLauncherConfig = vi.fn((patch: { downloadRoute?: string }) => {
      if (patch.downloadRoute === 'github') {
        githubAttempts += 1;
        if (githubAttempts === 1) {
          return Promise.resolve({ ok: false, error: 'save-refused' });
        }
        currentRoute = 'github';
        return Promise.resolve({ ok: true });
      }
      return Promise.resolve({ ok: true });
    });
    const launcherStatus = vi.fn(() => Promise.resolve({
      ok: true,
      version: '0.3.19',
      launcherPackage: false,
      downloadRoute: currentRoute,
      routes: [
        { id: 'cnb', label: 'CNB', detail: '国内镜像', verified: true },
        { id: 'github', label: 'GitHub', detail: '国际线路', verified: true },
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
    const cnbRadio = await screen.findByRole('radio', { name: 'CNB' });
    const githubRadio = screen.getByRole('radio', { name: 'GitHub' });

    await user.click(githubRadio);
    await waitFor(() => {
      expect(cnbRadio).toHaveAttribute('aria-checked', 'true');
      expect(screen.getByRole('alert')).toBeInTheDocument();
    });

    // Retry the exact same refused route — must not be swallowed by lastIssuedRouteRef.
    await user.click(githubRadio);
    await waitFor(() => {
      expect(githubAttempts).toBe(2);
      expect(githubRadio).toHaveAttribute('aria-checked', 'true');
      expect(cnbRadio).toHaveAttribute('aria-checked', 'false');
    });
  });

  it('HomeView reads recovery state from disableSuspectsAndStart response for safe vs recovered toast', async () => {
    const win = window as unknown as { launcherRecovery?: Record<string, unknown> };
    win.launcherRecovery = launcherRecovery;
    try {
      const user = userEvent.setup();
      const baseForensics = {
        plugins: [{ name: 'broken-plugin', spec: 'npm:broken-plugin@1.0.0', suspect: true }],
        evidence: [{ name: 'broken-plugin', line: 'SyntaxError: Unexpected token' }],
      };
      const disableSuspectsAndStart = vi.fn().mockResolvedValueOnce({
        ok: true,
        harnessRestarted: true,
        forensics: {
          ...baseForensics,
          recovery: { skipUserPlugins: true },
        },
      });
      const launcherStatus = vi.fn().mockResolvedValue({
        ok: true,
        version: '0.3.19',
        launcherPackage: false,
        downloadRoute: 'cnb',
        routes: [{ id: 'cnb', label: 'CNB', detail: '国内镜像', verified: true }],
        desktop: { state: 'error' },
        lastStart: { ok: false, error: 'startup failed' },
        forensics: baseForensics,
        config: {
          locale: 'zh',
          launcherTheme: 'light',
          downloadRoute: 'cnb',
          quitAfterStart: true,
          autoStartDesktop: false,
          askOnUpdate: true,
        },
      });

      const { unmount } = render((() => {
        createBaseShell({ disableSuspectsAndStart, launcherStatus });
        return <App />;
      })());

      const disableBtn = await screen.findByRole('button', { name: '禁用并启动 Wisle' });
      await user.click(disableBtn);
      const dialog = await screen.findByRole('alertdialog');
      await user.click(within(dialog).getByRole('button', { name: '禁用并启动 Wisle' }));

      await waitFor(() => {
        expect(disableSuspectsAndStart).toHaveBeenCalledWith(['broken-plugin']);
      });
      const warningNotice = await screen.findByText(/插件已禁用，仍需排查/);
      expect(warningNotice.closest('[data-slot="toast"]')).toHaveAttribute('data-tone', 'warning');

      unmount();

      // Second case: recovery.skipUserPlugins is false -> success tone toast.
      const disableOk = vi.fn().mockResolvedValueOnce({
        ok: true,
        harnessRestarted: true,
        recovery: { skipUserPlugins: false },
      });
      createBaseShell({ disableSuspectsAndStart: disableOk, launcherStatus });
      render(<App />);

      await user.click(await screen.findByRole('button', { name: '禁用并启动 Wisle' }));
      const dialog2 = await screen.findByRole('alertdialog');
      await user.click(within(dialog2).getByRole('button', { name: '禁用并启动 Wisle' }));

      await waitFor(() => {
        expect(disableOk).toHaveBeenCalledWith(['broken-plugin']);
      });
      const okNotice = await screen.findByText(/已禁用并启动 Wisle/);
      expect(okNotice.closest('[data-slot="toast"]')).toHaveAttribute('data-tone', 'success');
    } finally {
      delete win.launcherRecovery;
    }
  });

  it('SettingsView deduplicates refreshPlugins and refreshStatus calls on actPlugin', async () => {
    const user = userEvent.setup();
    const forensicsPayload = {
      plugins: [{ name: 'broken-plugin', spec: 'npm:broken-plugin@1.0.0', suspect: true }],
      evidence: [],
    };
    const pluginForensics = vi.fn().mockResolvedValue(forensicsPayload);
    const launcherStatus = vi.fn().mockResolvedValue({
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
    const disablePlugin = vi.fn()
      .mockResolvedValueOnce({ ok: true, harnessRestarted: true, forensics: forensicsPayload })
      .mockResolvedValueOnce({ ok: true, harnessRestarted: true })
      .mockResolvedValueOnce({ ok: true, harnessRestarted: false, error: 'restart-failed', forensics: forensicsPayload });

    createBaseShell({ pluginForensics, launcherStatus, disablePlugin });
    render(<App />);

    await user.click(await screen.findByRole('tab', { name: '设置' }));
    await screen.findByText('broken-plugin');

    // Case 1: response includes forensics -> exactly 1 refreshPlugins + 1 refreshStatus.
    pluginForensics.mockClear();
    launcherStatus.mockClear();
    await user.click(screen.getByRole('button', { name: '禁用' }));
    await waitFor(() => {
      expect(disablePlugin).toHaveBeenCalledTimes(1);
      expect(pluginForensics).toHaveBeenCalledTimes(1);
      expect(launcherStatus).toHaveBeenCalledTimes(1);
    });

    // Case 2: response omits forensics -> still exactly 1 refreshPlugins + 1 refreshStatus.
    pluginForensics.mockClear();
    launcherStatus.mockClear();
    await user.click(screen.getByRole('button', { name: '禁用' }));
    await waitFor(() => {
      expect(disablePlugin).toHaveBeenCalledTimes(2);
      expect(pluginForensics).toHaveBeenCalledTimes(1);
      expect(launcherStatus).toHaveBeenCalledTimes(1);
    });

    // Case 3: harnessRestarted === false with forensics -> switches to home;
    // actPlugin skips its own duplicate refresh, while setActiveTab('home') triggers
    // the Home tab's status refresh (1 from forensics + 1 from tab switch).
    pluginForensics.mockClear();
    launcherStatus.mockClear();
    await user.click(screen.getByRole('button', { name: '禁用' }));
    await waitFor(() => {
      expect(disablePlugin).toHaveBeenCalledTimes(3);
      expect(screen.getByRole('tab', { name: '首页' })).toHaveAttribute('aria-selected', 'true');
      expect(pluginForensics).toHaveBeenCalledTimes(1);
      expect(launcherStatus).toHaveBeenCalledTimes(2);
    });
  });
});
