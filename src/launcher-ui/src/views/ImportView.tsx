import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronRight, CircleAlert, FolderOpen, FolderPlus, Info, RotateCw, X } from 'kubai-icons-react/line';
import { cn } from '@/lib/utils';
import { useI18n } from '@/i18n';
import { useLauncher } from '@/lib/use-launcher';
import type { ImportScanPayload, ImportSessionRow, ProgressPayload } from '@/lib/shell-api';
import { formatError, importFailureLabel, importRefusalLabel } from '@/lib/errors';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Switch } from '@/components/ui/switch';
import { Popover, PopoverContent, PopoverTrigger, Tooltip } from '@/components/ui/tooltip';

type PresetId = 'dsh' | 'cursor' | 'claude' | 'vscode';
type CatId = 'sessions' | 'skills' | 'plugins' | 'mcp' | 'settings' | 'presets';

const CAT_IDS: readonly CatId[] = ['sessions', 'skills', 'plugins', 'mcp', 'settings', 'presets'];

function sessionGroupKey(rel: string): string {
  const idx = rel.indexOf('/');
  return idx === -1 ? rel : rel.slice(0, idx);
}

function sessionItemTitle(rel: string): string {
  const key = sessionGroupKey(rel);
  return rel.startsWith(`${key}/`) ? rel.slice(key.length + 1) : rel;
}

function shortenHome(cwd: string, homeDir: string): string {
  const home = homeDir.replace(/[/\\]+$/, '');
  if (!cwd) return '';
  if (home && (cwd === home || cwd.startsWith(`${home}\\`) || cwd.startsWith(`${home}/`))) {
    const rest = cwd.slice(home.length).replace(/\\/g, '/');
    return rest ? `~${rest}` : '~';
  }
  return cwd.replace(/\\/g, '/');
}

export function ImportView() {
  const { locale, t } = useI18n();
  const {
    shell,
    isSlimPackage,
    isRuntimeMissing,
    handoffToDesktop,
    confirm,
    notify,
    setActiveTab,
    onImportProgress,
  } = useLauncher();

  const [preset, setPreset] = useState<PresetId>('dsh');
  const [sourceHome, setSourceHome] = useState<string | undefined>(undefined);
  const [extraSkillDirs, setExtraSkillDirs] = useState<string[]>([]);
  const [activeCat, setActiveCat] = useState<CatId>('sessions');
  const [scan, setScan] = useState<ImportScanPayload | null>(null);
  const [scanning, setScanning] = useState(false);
  const [scanDone, setScanDone] = useState<string | null>(null);
  const [overwrite, setOverwrite] = useState(false);
  const [importAttachments, setImportAttachments] = useState(false);
  const [attachmentsTouched, setAttachmentsTouched] = useState(false);
  const [importing, setImporting] = useState(false);
  const [importStatusText, setImportStatusText] = useState('');
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});

  // Selections per category
  const [selSessions, setSelSessions] = useState<Set<string>>(() => new Set());
  const [selSkills, setSelSkills] = useState<Set<string>>(() => new Set());
  const [selPlugins, setSelPlugins] = useState<Set<string>>(() => new Set());
  const [selMcp, setSelMcp] = useState<Set<string>>(() => new Set());
  const [selSettings, setSelSettings] = useState<Set<string>>(() => new Set());
  const [selPresets, setSelPresets] = useState<Set<string>>(() => new Set());

  const opSeqRef = useRef(0);
  const scanSeqRef = useRef(0);
  const activeOpIdRef = useRef('');
  const hasRenderedOnceRef = useRef(false);

  const runScan = useCallback(async (opts?: { silent?: boolean; nextPreset?: PresetId; nextHome?: string; nextExtras?: string[] }) => {
    if (!shell?.scanImport) return;
    const seq = ++scanSeqRef.current;
    const p = opts?.nextPreset ?? preset;
    const home = p === 'dsh' ? (opts?.nextHome ?? sourceHome) : undefined;
    const extras = opts?.nextExtras ?? extraSkillDirs;
    setScanning(true);
    try {
      const data = await shell.scanImport({
        sourcePreset: p,
        sourceHome: home,
        extraSkillDirs: extras.slice(),
      });
      if (seq !== scanSeqRef.current) return;
      setScan(data);

      const sessions = Array.isArray(data?.sessions) ? data.sessions : [];
      const skills = Array.isArray(data?.skills) ? data.skills : [];
      const plugins = Array.isArray(data?.plugins) ? data.plugins : [];
      const mcp = Array.isArray(data?.mcp) ? data.mcp : [];
      const settings = Array.isArray(data?.settings) ? data.settings : [];
      const presets = Array.isArray(data?.presets) ? data.presets : [];

      const preserve = hasRenderedOnceRef.current;
      hasRenderedOnceRef.current = true;

      if (isSlimPackage) {
        setSelSessions(new Set());
        setSelSkills(new Set());
        setSelPlugins(new Set());
        setSelMcp(new Set());
        setSelSettings(new Set());
        setSelPresets(new Set());
        setImportAttachments(false);
      } else {
        setSelSessions((prev) => {
          const valid = new Set(sessions.filter((r) => !r.unsupported && !r.mixedEncoding).map((r) => r.rel));
          if (!preserve) return valid;
          const next = new Set<string>();
          for (const v of prev) if (valid.has(v)) next.add(v);
          return next;
        });
        setSelSkills((prev) => {
          const valid = new Set(skills.map((r) => r.id));
          if (!preserve) return valid;
          const next = new Set<string>();
          for (const v of prev) if (valid.has(v)) next.add(v);
          return next;
        });
        setSelPlugins((prev) => {
          const valid = new Set(plugins.filter((r) => !r.skipped && !r.targetUnreadable).map((r) => r.name));
          if (!preserve) return valid;
          const next = new Set<string>();
          for (const v of prev) if (valid.has(v)) next.add(v);
          return next;
        });
        setSelMcp((prev) => {
          const valid = new Set(mcp.map((r) => r.id));
          if (!preserve) return valid;
          const next = new Set<string>();
          for (const v of prev) if (valid.has(v)) next.add(v);
          return next;
        });
        setSelSettings((prev) => {
          const valid = new Set(settings.filter((r) => !r.unsupported).map((r) => r.id));
          if (!preserve) return valid;
          const next = new Set<string>();
          for (const v of prev) if (valid.has(v)) next.add(v);
          return next;
        });
        setSelPresets((prev) => {
          const valid = new Set(presets.filter((r) => !r.broken).map((r) => r.id));
          if (!preserve) return valid;
          const next = new Set<string>();
          for (const v of prev) if (valid.has(v)) next.add(v);
          return next;
        });
        if (!attachmentsTouched) {
          setImportAttachments(Boolean(data?.hasAttachments) && sessions.some((r) => !r.unsupported && !r.mixedEncoding));
        }
      }

      if (!opts?.silent) {
        setScanDone(t('import.scanDone'));
        setTimeout(() => {
          if (seq === scanSeqRef.current) setScanDone(null);
        }, 1600);
      }
    } catch (error) {
      if (seq !== scanSeqRef.current) return;
      notify({ body: formatError(error, locale), tone: 'error' });
    } finally {
      if (seq === scanSeqRef.current) {
        setScanning(false);
      }
    }
  }, [shell, preset, sourceHome, extraSkillDirs, isSlimPackage, attachmentsTouched, locale, notify, t]);

  useEffect(() => {
    void runScan({ silent: true });
    // Only scan automatically when entering Import view or changing preset/extras.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    return onImportProgress((payload: ProgressPayload) => {
      if (!activeOpIdRef.current || payload?.op !== activeOpIdRef.current) return;
      if (payload.phase === 'done') {
        setImportStatusText(t('import.doneSummary'));
        return;
      }
      if (payload.phase === 'cancelled') {
        setImportStatusText(t('progress.phase.cancelled'));
        return;
      }
      if (payload.phase === 'blocked') {
        setImportStatusText(t('import.blockedLine'));
        return;
      }
      const catKey = `import.cat.${payload.phase}` as Parameters<typeof t>[0];
      const item = payload.rel || payload.id || payload.name || payload.ref || '';
      setImportStatusText(t('import.progressLine', {
        label: t(catKey),
        done: payload.done ?? 0,
        total: payload.total ?? 0,
        item: item ? `: ${item}` : '',
      }));
    });
  }, [onImportProgress, t]);

  const handlePresetChange = (next: PresetId) => {
    if (next === preset) return;
    setPreset(next);
    hasRenderedOnceRef.current = false;
    if (next !== 'dsh' && activeCat !== 'mcp' && activeCat !== 'skills') {
      setActiveCat('mcp');
    }
    void runScan({ silent: true, nextPreset: next });
  };

  const sessions = useMemo(() => (Array.isArray(scan?.sessions) ? scan!.sessions! : []), [scan]);
  const skills = useMemo(() => (Array.isArray(scan?.skills) ? scan!.skills! : []), [scan]);
  const plugins = useMemo(() => (Array.isArray(scan?.plugins) ? scan!.plugins! : []), [scan]);
  const mcp = useMemo(() => (Array.isArray(scan?.mcp) ? scan!.mcp! : []), [scan]);
  const settings = useMemo(() => (Array.isArray(scan?.settings) ? scan!.settings! : []), [scan]);
  const presets = useMemo(() => (Array.isArray(scan?.presets) ? scan!.presets! : []), [scan]);

  const sessionGroups = useMemo(() => {
    const map = new Map<string, ImportSessionRow[]>();
    for (const row of sessions) {
      const key = sessionGroupKey(row.rel);
      const list = map.get(key) ?? [];
      list.push(row);
      map.set(key, list);
    }
    return [...map.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  }, [sessions]);

  const groupLabel = (key: string, items: ImportSessionRow[]) => {
    const withCwd = items.find((r) => r.cwd);
    if (withCwd?.cwd) return shortenHome(withCwd.cwd, scan?.homeDir || '');
    if (key === '_no-cwd') return t('import.groupNoCwd');
    if (/^--.+--$/.test(key)) return t('import.groupWorkspace', { name: key.slice(2, -2) });
    return key || t('import.groupDefault');
  };

  const toggleAllInCat = (on: boolean) => {
    if (isSlimPackage) return;
    if (activeCat === 'sessions') {
      setSelSessions(on ? new Set(sessions.filter((r) => !r.unsupported && !r.mixedEncoding).map((r) => r.rel)) : new Set());
    } else if (activeCat === 'skills') {
      setSelSkills(on ? new Set(skills.map((r) => r.id)) : new Set());
    } else if (activeCat === 'plugins') {
      setSelPlugins(on ? new Set(plugins.filter((r) => !r.skipped && !r.targetUnreadable).map((r) => r.name)) : new Set());
    } else if (activeCat === 'mcp') {
      setSelMcp(on ? new Set(mcp.map((r) => r.id)) : new Set());
    } else if (activeCat === 'settings') {
      setSelSettings(on ? new Set(settings.filter((r) => !r.unsupported).map((r) => r.id)) : new Set());
    } else if (activeCat === 'presets') {
      setSelPresets(on ? new Set(presets.filter((r) => !r.broken).map((r) => r.id)) : new Set());
    }
  };

  const toggleItem = (setFn: React.Dispatch<React.SetStateAction<Set<string>>>, id: string, checked: boolean) => {
    setFn((prev) => {
      const next = new Set(prev);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  };

  const summarizeResult = (result: Record<string, unknown> | null): string => {
    if (!result) return t('import.noResult');
    if (result.cancelled) return t('import.cancelledSummary');
    if (result.empty) return t('import.emptySummary');
    const issues: string[] = [];
    if (typeof result.error === 'string' && result.error) {
      issues.push(importRefusalLabel(result.error, locale));
    }
    const failedLines: string[] = [];
    let totalFailed = 0;
    for (const key of ['sessions', 'skills', 'plugins', 'mcp', 'settings', 'credentials', 'presets']) {
      const list = Array.isArray(result[key]) ? (result[key] as Array<Record<string, unknown>>) : [];
      for (const row of list) {
        if (row?.status === 'failed') {
          totalFailed += 1;
          failedLines.push(`${String(row.rel || row.id || row.name || row.ref || '')}: ${importFailureLabel(String(row.error || ''), locale)}`);
        }
      }
    }
    if (totalFailed > 0) {
      issues.push(t('import.failedCount', { count: totalFailed }), ...failedLines.slice(0, 6));
    }
    if (!issues.length) issues.push(t('import.doneSummary'));
    if (result.kernelStopped) issues.push(t('import.kernelStopped'));
    return issues.join('\n');
  };

  const startImport = async () => {
    if (importing || isSlimPackage) return;
    if (overwrite) {
      const ok = await confirm({
        title: t('import.overwriteConfirmTitle'),
        body: t('import.overwriteConfirmBody'),
        confirmText: t('import.overwriteConfirmOk'),
        cancelText: t('common.cancel'),
        danger: true,
      });
      if (!ok) return;
    }
    if (!shell?.runImport) {
      notify({ body: t('import.unavailable'), tone: 'error' });
      return;
    }
    const seq = ++opSeqRef.current;
    const myOpId = `ui-import-${Date.now().toString(36)}-${seq}`;
    activeOpIdRef.current = myOpId;
    setImporting(true);
    setImportStatusText(t('import.importing'));
    try {
      const res = await shell.runImport({
        sourcePreset: preset,
        sourceHome: preset === 'dsh' ? sourceHome : undefined,
        extraSkillDirs: extraSkillDirs.slice(),
        opId: myOpId,
        overwrite,
        importAttachments,
        selectedRels: [...selSessions],
        selectedSkillIds: [...selSkills],
        selectedPluginNames: [...selPlugins],
        selectedMcpIds: [...selMcp],
        selectedSettingIds: [...selSettings],
        selectedPresetIds: [...selPresets],
      });
      if (seq === opSeqRef.current) {
        const text = summarizeResult(res);
        setImportStatusText(text);
        if (res?.ok === false && !res.cancelled) {
          notify({ title: t('import.incompleteTitle'), body: text, tone: 'error' });
        }
      }
    } catch {
      if (seq === opSeqRef.current) {
        setImportStatusText(t('import.failedFallback'));
        notify({ body: t('import.failedFallback'), tone: 'error' });
      }
    } finally {
      if (seq === opSeqRef.current) {
        activeOpIdRef.current = '';
        setImporting(false);
      }
    }
  };

  const cancelImport = async () => {
    if (!shell?.cancelImport || !activeOpIdRef.current) return;
    try {
      const res = await shell.cancelImport({ opId: activeOpIdRef.current });
      if (res && res.ok === false) {
        notify({ body: t('import.cancelRejected'), tone: 'error' });
      }
    } catch {
      notify({ body: t('import.cancelRejected'), tone: 'error' });
    }
  };

  const ideCount = (id: string) => {
    const hit = scan?.ideSources?.find((s) => s.preset === id);
    return hit ? Number(hit.mcpCount || 0) + Number(hit.skillDirCount || 0) : 0;
  };

  const catCount = (cat: CatId) => {
    const map: Record<CatId, [number, number]> = {
      sessions: [selSessions.size, sessions.length],
      skills: [selSkills.size, skills.length],
      plugins: [selPlugins.size, plugins.length],
      mcp: [selMcp.size, mcp.length],
      settings: [selSettings.size, settings.length],
      presets: [selPresets.size, presets.length],
    };
    const [sel, total] = map[cat];
    return isSlimPackage ? String(total) : `${sel}/${total}`;
  };

  const presetOptions = (['dsh', 'cursor', 'claude', 'vscode'] as const).map((id) => {
    const c = id === 'dsh' ? 0 : ideCount(id);
    const label = id === 'dsh' ? t('import.presetDsh') : id === 'cursor' ? 'Cursor' : id === 'claude' ? 'Claude' : 'VS Code';
    return {
      value: id,
      label: (
        <span className="inline-flex items-center gap-1.5">
          {label}
          {c > 0 ? (
            <span className="rounded-full bg-[var(--bg-active)] px-1.5 text-[10px] font-semibold leading-4 tabular-nums">
              {c}
            </span>
          ) : null}
        </span>
      ),
    };
  });

  const settingLabel = (id: string) => {
    const key = `import.setting.${id}` as Parameters<typeof t>[0];
    const resolved = t(key);
    return resolved === key ? id : resolved;
  };

  const skillSourceLabel = (source?: string): string => {
    if (!source || source === 'extra') return t('import.skillSource.extra');
    if (source === 'home') return t('import.skillSource.home');
    if (source === 'agents') return t('import.skillSource.agents');
    if (source.startsWith('ide')) return t('import.skillSource.ide');
    return source;
  };

  const pluginSkipLabel = (reason?: string): string => {
    if (reason === 'template' || reason === 'dropped' || reason === 'local-spec' || reason === 'unsupported') {
      return t(`import.pluginSkip.${reason}`);
    }
    return reason || '';
  };

  return (
    <section id="panel-import" role="tabpanel" aria-labelledby="tab-import" className="launcher-view-enter flex min-h-0 flex-1 flex-col gap-4">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-col gap-0.5">
          <h2 className="m-0 text-[20px] font-semibold leading-7 tracking-[-0.02em] text-[var(--ink-primary)]">
            {t('import.title')}
          </h2>
          <p className="m-0 text-[12px] text-[var(--ink-secondary)]">
            {isSlimPackage ? t('import.previewLede') : t('import.lede')}
          </p>
        </div>
        <Popover>
          <PopoverTrigger className="inline-flex h-7 items-center gap-1.5 rounded-[var(--radius-control)] px-2.5 text-[12px] font-medium text-[var(--ink-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]">
            <Info size={14} strokeWidth={1.5} trigger="auto" aria-hidden="true" />
            {t('import.scopeButton')}
          </PopoverTrigger>
          <PopoverContent align="end" className="whitespace-pre-line">
            {t('import.scopeDetail')}
          </PopoverContent>
        </Popover>
      </header>

      {isRuntimeMissing ? (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--radius-surface)] bg-[var(--warning-soft)] px-4 py-3 text-[13px] shadow-[inset_0_0_0_1px_var(--warning-border)]">
          <div className="flex items-center gap-2">
            <CircleAlert size={16} strokeWidth={1.5} trigger="none" className="shrink-0 text-[var(--warning)]" aria-hidden="true" />
            <span className="font-medium text-[var(--ink-primary)]">{t('versions.needInstallTitle')}</span>
            <span className="text-[12px] text-[var(--ink-secondary)]">{t('import.needInstallDesc')}</span>
          </div>
          <Button variant="link" size="sm" onClick={() => setActiveTab('home')}>
            {t('versions.goHomeInstall')}
          </Button>
        </div>
      ) : null}

      {isSlimPackage && !isRuntimeMissing ? (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--radius-surface)] bg-[var(--warning-soft)] px-4 py-3 shadow-[inset_0_0_0_1px_var(--warning-border)]">
          <div className="flex min-w-0 flex-1 items-start gap-2.5">
            <CircleAlert size={16} strokeWidth={1.5} trigger="none" className="mt-0.5 shrink-0 text-[var(--warning)]" aria-hidden="true" />
            <div className="flex flex-col gap-0.5">
              <strong className="text-[13px] font-semibold text-[var(--ink-primary)]">{t('import.slimBannerTitle')}</strong>
              <span className="text-[12px] text-[var(--ink-secondary)]">{t('import.slimBannerDesc')}</span>
            </div>
          </div>
          <Button variant="primary" size="sm" onClick={() => void handoffToDesktop('import')}>
            {t('import.openDesktopImport')}
          </Button>
        </div>
      ) : null}

      {/* Streamlined Toolbar Row */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <SegmentedControl
          value={preset}
          onValueChange={handlePresetChange}
          options={presetOptions}
          aria-label={t('import.presetsLabel')}
        />
        <div className="flex flex-wrap items-center gap-2">
          {preset === 'dsh' ? (
            <Button
              variant="secondary"
              size="sm"
              disabled={importing}
              onClick={async () => {
                const picked = await shell?.pickImportSource?.();
                if (picked) {
                  setSourceHome(picked);
                  hasRenderedOnceRef.current = false;
                  setAttachmentsTouched(false);
                  void runScan({ silent: true, nextHome: picked });
                }
              }}
            >
              <FolderOpen size={13} strokeWidth={1.5} trigger="auto" aria-hidden="true" />
              {t('import.pickSource')}
            </Button>
          ) : null}
          <Button
            variant="secondary"
            size="sm"
            disabled={importing}
            onClick={async () => {
              const picked = await shell?.pickSkillDir?.();
              if (picked && !extraSkillDirs.includes(picked)) {
                const next = [...extraSkillDirs, picked];
                setExtraSkillDirs(next);
                void runScan({ silent: true, nextExtras: next });
              }
            }}
          >
            <FolderPlus size={13} strokeWidth={1.5} trigger="auto" aria-hidden="true" />
            {t('import.pickSkill')}
          </Button>
          <Button
            variant="secondary"
            size="sm"
            busy={scanning}
            busyLabel={t('import.scanning')}
            doneLabel={scanDone}
            disabled={importing}
            onClick={() => void runScan()}
          >
            <RotateCw size={13} strokeWidth={1.5} trigger="auto" aria-hidden="true" />
            {t('import.rescan')}
          </Button>
        </div>
      </div>

      {/* Compact Source Path & Extra Dirs */}
      <div className="flex flex-col gap-1.5">
        <p className="selectable m-0 truncate font-mono text-[11px] leading-4 text-[var(--ink-tertiary)]" title={scan?.sourceHome || ''}>
          {scan?.sourceHome
            ? `${scan.sourceHome} · ${scan.sourceHasData ? t('import.hasData') : t('import.noData')}${scan.destEmpty ? ` · ${t('import.destEmpty')}` : ''}`
            : t('import.noScanResult')}
        </p>
        {extraSkillDirs.length > 0 ? (
          <div className="flex flex-wrap gap-1.5">
            {extraSkillDirs.map((dir) => (
              <span
                key={dir}
                className="inline-flex max-w-full items-center gap-1 rounded-[var(--radius-badge)] bg-[var(--bg-surface)] px-2 py-0.5 font-mono text-[11px] text-[var(--ink-secondary)] shadow-[inset_0_0_0_1px_var(--border-default)]"
              >
                <span className="truncate">{dir}</span>
                <button
                  type="button"
                  disabled={importing}
                  aria-label={t('import.removeSkillDirAria', { dir })}
                  onClick={() => {
                    const next = extraSkillDirs.filter((d) => d !== dir);
                    setExtraSkillDirs(next);
                    void runScan({ silent: true, nextExtras: next });
                  }}
                  className="inline-flex h-4 w-4 items-center justify-center rounded-[4px] hover:bg-[var(--bg-hover)]"
                >
                  <X size={11} strokeWidth={2} trigger="none" aria-hidden="true" />
                </button>
              </span>
            ))}
          </div>
        ) : null}
      </div>

      {/* Unified Selection Board */}
      <Card className={cn('flex min-h-[240px] flex-1 flex-col overflow-hidden', isRuntimeMissing && 'pointer-events-none opacity-55')}>
        {/* Integrated Category Tabs + Select All/None */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-3 py-2">
          <div role="tablist" aria-orientation="horizontal" className="flex flex-wrap items-center gap-1">
            {CAT_IDS.map((cat) => {
              const active = activeCat === cat;
              const catKey = `import.cat.${cat}` as Parameters<typeof t>[0];
              return (
                <button
                  key={cat}
                  id={`icat-${cat}`}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setActiveCat(cat)}
                  className={cn(
                    'inline-flex h-7 items-center gap-1.5 rounded-[var(--radius-control)] px-2.5 text-[12px] leading-4 transition-colors',
                    active
                      ? 'bg-[var(--bg-active)] font-medium text-[var(--ink-primary)]'
                      : 'text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]',
                  )}
                >
                  <span>{t(catKey)}</span>
                  <span className="font-mono text-[11px] text-[var(--ink-tertiary)] tabular-nums">{catCount(cat)}</span>
                </button>
              );
            })}
          </div>
          {!isSlimPackage ? (
            <div className="flex items-center gap-1">
              <Button variant="ghost" size="sm" disabled={importing} onClick={() => toggleAllInCat(true)}>
                {t('import.selectAll')}
              </Button>
              <Button variant="ghost" size="sm" disabled={importing} onClick={() => toggleAllInCat(false)}>
                {t('import.selectNone')}
              </Button>
            </div>
          ) : null}
        </div>

        {/* Scrollable Board Body */}
        <div className="import-board-body min-h-[128px] flex-1 overflow-y-auto">
          {activeCat === 'sessions' ? (
            sessions.length === 0 ? (
              <div className="p-6 text-center text-[12px] text-[var(--ink-tertiary)]">{t('import.emptyList')}</div>
            ) : (
              <ul className="m-0 list-none divide-y divide-[var(--border-subtle)] p-0">
                {sessionGroups.map(([key, items]) => {
                  const defaultCollapsed = items.length >= 8;
                  const collapsed = collapsedGroups[key] ?? defaultCollapsed;
                  const selectable = items.filter((r) => !r.unsupported && !r.mixedEncoding);
                  const checkedCount = selectable.filter((r) => selSessions.has(r.rel)).length;
                  const allChecked = selectable.length > 0 && checkedCount === selectable.length;
                  const someChecked = checkedCount > 0 && checkedCount < selectable.length;
                  const label = groupLabel(key, items);
                  return (
                    <li key={key} className="import-session-group m-0">
                      <div className="import-session-heading flex items-center bg-[var(--bg-surface-subtle)] py-2">
                        <button
                          type="button"
                          aria-expanded={!collapsed}
                          aria-label={t('import.foldAria', { label })}
                          onClick={() => setCollapsedGroups((prev) => ({ ...prev, [key]: !collapsed }))}
                          className="import-session-fold inline-flex shrink-0 items-center justify-center rounded-[var(--radius-xs)] text-[var(--ink-tertiary)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
                        >
                          <ChevronRight
                            size={13}
                            strokeWidth={2}
                            trigger="none"
                            className={cn('transition-transform duration-[150ms]', !collapsed && 'rotate-90')}
                            aria-hidden="true"
                          />
                        </button>
                        <Checkbox
                          hidden={isSlimPackage}
                          disabled={selectable.length === 0 || importing}
                          checked={allChecked}
                          indeterminate={someChecked}
                          onCheckedChange={(on) => {
                            setSelSessions((prev) => {
                              const next = new Set(prev);
                              for (const row of selectable) {
                                if (on) next.add(row.rel);
                                else next.delete(row.rel);
                              }
                              return next;
                            });
                          }}
                        />
                        <span className="truncate text-[12px] font-medium text-[var(--ink-primary)]">{label}</span>
                        <span className="ml-auto shrink-0 text-[11px] text-[var(--ink-tertiary)] tabular-nums">
                          {t('import.groupCount', { count: items.length })}
                        </span>
                      </div>
                      {!collapsed ? (
                        <ul className="m-0 list-none divide-y divide-[var(--border-subtle)] p-0">
                          {items.map((row) => {
                            const disabled = Boolean(row.unsupported || row.mixedEncoding) || isSlimPackage || importing;
                            return (
                              <li key={row.rel} className="import-session-row flex items-start gap-2.5 py-2.5 pr-4">
                                <label className="flex w-full cursor-pointer items-start gap-2.5">
                                  <Checkbox
                                    hidden={isSlimPackage}
                                    name="session-rel"
                                    value={row.rel}
                                    disabled={disabled}
                                    checked={selSessions.has(row.rel)}
                                    onCheckedChange={(on) => toggleItem(setSelSessions, row.rel, on)}
                                    className="mt-0.5"
                                  />
                                  <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                                    <div className="flex flex-wrap items-center gap-1.5">
                                      <span className="truncate text-[13px] text-[var(--ink-primary)]">
                                        {row.title || row.id || sessionItemTitle(row.rel)}
                                      </span>
                                      {row.unsupported || row.mixedEncoding ? <Badge variant="warning">{t('import.badge.incompatible')}</Badge> : null}
                                      {!disabled && row.conflict ? <Badge variant="neutral">{t('import.badge.exists')}</Badge> : null}
                                    </div>
                                    <span className="truncate text-[11px] text-[var(--ink-tertiary)]">
                                      {[
                                        row.id,
                                        row.createdAt ? new Date(row.createdAt).toLocaleString(locale === 'en' ? 'en-US' : 'zh-CN') : '',
                                        row.mixedEncoding ? t('import.sessionMeta.mixedEncoding') : '',
                                        row.unsupported ? t('import.sessionMeta.unsupported') : '',
                                        row.compressedLog ? t('import.sessionMeta.compressedLog') : '',
                                      ].filter(Boolean).join(' · ')}
                                    </span>
                                  </div>
                                </label>
                              </li>
                            );
                          })}
                        </ul>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            )
          ) : null}

          {activeCat === 'skills' ? (
            skills.length === 0 ? (
              <div className="p-6 text-center text-[12px] text-[var(--ink-tertiary)]">{t('import.emptyList')}</div>
            ) : (
              <ul className="m-0 list-none divide-y divide-[var(--border-subtle)] p-0">
                {skills.map((row) => (
                  <li key={row.id} className="px-4 py-2.5">
                    <label className="flex w-full cursor-pointer items-start gap-2.5">
                      <Checkbox
                        hidden={isSlimPackage}
                        disabled={importing}
                        checked={selSkills.has(row.id)}
                        onCheckedChange={(on) => toggleItem(setSelSkills, row.id, on)}
                        className="mt-0.5"
                      />
                      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-[13px] text-[var(--ink-primary)]">{row.displayName || row.name}</span>
                          {Array.isArray(row.sourceCollision) && row.sourceCollision.length > 1 ? (
                            <Badge variant="warning">{t('import.badge.collision')}</Badge>
                          ) : null}
                          {row.conflict ? <Badge variant="neutral">{t('import.badge.exists')}</Badge> : null}
                        </div>
                        <span className="text-[11px] text-[var(--ink-tertiary)]">
                          {Array.isArray(row.sourceCollision) && row.sourceCollision.length > 1
                            ? t('import.skillCollision', {
                                base: skillSourceLabel(row.source),
                                peers: row.sourceCollision
                                  .filter((s) => s !== row.source)
                                  .map(skillSourceLabel)
                                  .join(locale === 'en' ? ', ' : '、') || row.sourceCollision.map(skillSourceLabel).join(locale === 'en' ? ', ' : '、'),
                              })
                            : skillSourceLabel(row.source)}
                        </span>
                      </div>
                    </label>
                  </li>
                ))}
              </ul>
            )
          ) : null}

          {activeCat === 'plugins' ? (
            plugins.length === 0 ? (
              <div className="p-6 text-center text-[12px] text-[var(--ink-tertiary)]">{t('import.emptyList')}</div>
            ) : (
              <ul className="m-0 list-none divide-y divide-[var(--border-subtle)] p-0">
                {plugins.map((row) => {
                  const disabled = Boolean(row.skipped || row.targetUnreadable) || isSlimPackage || importing;
                  return (
                    <li key={row.name} className="px-4 py-2.5">
                      <label className="flex w-full cursor-pointer items-start gap-2.5">
                        <Checkbox
                          hidden={isSlimPackage}
                          disabled={disabled}
                          checked={selPlugins.has(row.name)}
                          onCheckedChange={(on) => toggleItem(setSelPlugins, row.name, on)}
                          className="mt-0.5"
                        />
                        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="text-[13px] text-[var(--ink-primary)]">{row.name}</span>
                            {row.skipped || row.targetUnreadable ? <Badge variant="warning">{t('import.badge.skip')}</Badge> : null}
                            {!row.skipped && row.alreadyInstalled ? <Badge variant="neutral">{t('import.badge.installed')}</Badge> : null}
                          </div>
                          <span className="truncate font-mono text-[11px] text-[var(--ink-tertiary)]">
                            {isSlimPackage
                              ? t('import.pluginSlimNote')
                              : row.skipped || row.targetUnreadable
                                ? (pluginSkipLabel(row.reason) || row.spec || '')
                                : row.alreadyInstalled
                                  ? t('import.pluginAlreadyInstalled', {
                                      dest: row.installedSpec ? t('import.pluginDestPrefix', { spec: row.installedSpec }) : '',
                                      spec: row.spec || '',
                                    })
                                  : (row.spec || '')}
                          </span>
                        </div>
                      </label>
                    </li>
                  );
                })}
              </ul>
            )
          ) : null}

          {activeCat === 'mcp' ? (
            mcp.length === 0 ? (
              <div className="p-6 text-center text-[12px] text-[var(--ink-tertiary)]">{t('import.emptyList')}</div>
            ) : (
              <ul className="m-0 list-none divide-y divide-[var(--border-subtle)] p-0">
                {mcp.map((row) => (
                  <li key={row.id} className="px-4 py-2.5">
                    <label className="flex w-full cursor-pointer items-start gap-2.5">
                      <Checkbox
                        hidden={isSlimPackage}
                        disabled={importing}
                        checked={selMcp.has(row.id)}
                        onCheckedChange={(on) => toggleItem(setSelMcp, row.id, on)}
                        className="mt-0.5"
                      />
                      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-[13px] text-[var(--ink-primary)]">{row.name || row.id}</span>
                          {row.hasSecrets ? <Badge variant="neutral">{t('import.badge.secretHidden')}</Badge> : null}
                          {row.conflict ? <Badge variant="neutral">{t('import.badge.exists')}</Badge> : null}
                        </div>
                        <span className="truncate font-mono text-[11px] text-[var(--ink-tertiary)]">
                          {[row.enabled === false ? t('import.mcpDisabled') : t('import.mcpEnabled'), row.transport, row.endpoint].filter(Boolean).join(' · ')}
                        </span>
                      </div>
                    </label>
                  </li>
                ))}
              </ul>
            )
          ) : null}

          {activeCat === 'settings' ? (
            settings.length === 0 ? (
              <div className="p-6 text-center text-[12px] text-[var(--ink-tertiary)]">{t('import.emptyList')}</div>
            ) : (
              <ul className="m-0 list-none divide-y divide-[var(--border-subtle)] p-0">
                {settings.map((row) => {
                  const disabled = Boolean(row.unsupported) || isSlimPackage || importing;
                  return (
                    <li key={row.id} className="px-4 py-2.5">
                      <label className="flex w-full cursor-pointer items-start gap-2.5">
                        <Checkbox
                          hidden={isSlimPackage}
                          disabled={disabled}
                          checked={selSettings.has(row.id)}
                          onCheckedChange={(on) => toggleItem(setSelSettings, row.id, on)}
                          className="mt-0.5"
                        />
                        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="text-[13px] text-[var(--ink-primary)]">{settingLabel(row.id)}</span>
                            {row.unsupported ? <Badge variant="warning">{t('import.badge.skip')}</Badge> : null}
                          </div>
                          <span className="text-[11px] text-[var(--ink-tertiary)]">
                            {row.id === 'agents-md'
                              ? t('import.settingMeta.agents')
                              : row.id === 'invalid-settings'
                                ? t('import.settingMeta.invalid')
                                : row.unsupported
                                  ? t('import.settingMeta.unsupported')
                                  : [
                                      row.active ? t('import.settingMeta.active') : t('import.settingMeta.legacy'),
                                      Array.isArray(row.credentialRefs) && row.credentialRefs.length
                                        ? t('import.settingMeta.credRefs', { refs: row.credentialRefs.join(', ') })
                                        : '',
                                    ].filter(Boolean).join(' · ')}
                          </span>
                        </div>
                      </label>
                    </li>
                  );
                })}
              </ul>
            )
          ) : null}

          {activeCat === 'presets' ? (
            presets.length === 0 ? (
              <div className="p-6 text-center text-[12px] text-[var(--ink-tertiary)]">{t('import.emptyList')}</div>
            ) : (
              <ul className="m-0 list-none divide-y divide-[var(--border-subtle)] p-0">
                {presets.map((row) => {
                  const disabled = Boolean(row.broken) || isSlimPackage || importing;
                  return (
                    <li key={row.id} className="px-4 py-2.5">
                      <label className="flex w-full cursor-pointer items-start gap-2.5">
                        <Checkbox
                          hidden={isSlimPackage}
                          disabled={disabled}
                          checked={selPresets.has(row.id)}
                          onCheckedChange={(on) => toggleItem(setSelPresets, row.id, on)}
                          className="mt-0.5"
                        />
                        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="text-[13px] text-[var(--ink-primary)]">{row.id}</span>
                            {row.broken ? <Badge variant="warning">{t('import.badge.brokenPreset')}</Badge> : null}
                          </div>
                          <span className="text-[11px] text-[var(--ink-tertiary)]">
                            {row.broken ? t('import.presetMeta.broken') : t('import.presetMeta.ok')}
                          </span>
                        </div>
                      </label>
                    </li>
                  );
                })}
              </ul>
            )
          ) : null}
        </div>

        {/* Sticky Footer inside Board */}
        <div className="flex flex-col gap-2.5 border-t border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-4 py-3">
          {importStatusText ? (
            <p
              id="import-result"
              role="status"
              aria-live="polite"
              className="selectable m-0 max-h-24 overflow-y-auto whitespace-pre-wrap break-words rounded-[var(--radius-control)] bg-[var(--bg-surface)] px-3 py-2 text-[12px] leading-4 text-[var(--ink-secondary)] shadow-[inset_0_0_0_1px_var(--border-subtle)]"
            >
              {importStatusText}
            </p>
          ) : null}
          <div className="flex flex-wrap items-center justify-between gap-3">
            {!isSlimPackage ? (
              <div className="flex flex-wrap items-center gap-4">
                <Tooltip content={t('import.overwriteTooltip')}>
                  <label className="inline-flex cursor-pointer items-center gap-2 text-[12px] text-[var(--ink-secondary)]">
                    <Switch checked={overwrite} onCheckedChange={setOverwrite} disabled={importing} />
                    <span>{t('import.overwriteTitle')}</span>
                  </label>
                </Tooltip>
                <Tooltip content={t('import.attachmentsTooltip')}>
                  <label className="inline-flex cursor-pointer items-center gap-2 text-[12px] text-[var(--ink-secondary)]">
                    <Switch
                      checked={importAttachments}
                      onCheckedChange={(on) => {
                        setAttachmentsTouched(true);
                        setImportAttachments(on);
                      }}
                      disabled={importing}
                    />
                    <span>{t('import.attachmentsTitle')}</span>
                  </label>
                </Tooltip>
              </div>
            ) : (
              <span className="text-[12px] text-[var(--ink-tertiary)] tabular-nums">
                {t('import.previewSummary', {
                  sessions: sessions.length,
                  skills: skills.length,
                  plugins: plugins.length,
                  mcp: mcp.length,
                  settings: settings.length,
                  presets: presets.length,
                })}
              </span>
            )}

            <div className="ml-auto flex items-center gap-2">
              {!isSlimPackage ? (
                <>
                  {importing ? (
                    <Button variant="secondary" size="md" onClick={() => void cancelImport()}>
                      {t('import.cancelImport')}
                    </Button>
                  ) : null}
                  <Button
                    id="btn-import"
                    variant="primary"
                    size="md"
                    busy={importing}
                    busyLabel={t('import.importing')}
                    onClick={() => void startImport()}
                  >
                    {t('import.startImport')}
                  </Button>
                </>
              ) : (
                <Button variant="primary" size="md" onClick={() => void handoffToDesktop('import')}>
                  {t('import.openDesktopImport')}
                </Button>
              )}
            </div>
          </div>
        </div>
      </Card>
    </section>
  );
}
