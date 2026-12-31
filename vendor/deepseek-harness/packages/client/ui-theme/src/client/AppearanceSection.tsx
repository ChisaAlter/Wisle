/**
 * Appearance settings section: color scheme, theme library, wallpaper, glass, typography.
 * Registered as `settings.section` id `appearance` by this package.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import clsx from 'clsx'
import {
  InfoTip,
  Button, IconChevronDownOutline14, IconChevronRightOutline14, Input, SettingsPage, SettingsPageHeader, Switch,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsLocale, PropsRenderSlots, PropsRuntime, PropsStore } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type { ThemeFamily } from '../theme-family.ts'
import {
  DEFAULT_CODE_FONT_SIZE,
  DEFAULT_GLASS_OPACITY,
  DEFAULT_INTERFACE_FONT_SIZE,
  GLASS_OPACITY_STEP,
  MAX_CODE_FONT_SIZE,
  MAX_GLASS_OPACITY,
  MAX_INTERFACE_FONT_SIZE,
  MIN_CODE_FONT_SIZE,
  MIN_INTERFACE_FONT_SIZE,
} from '../theme-family.ts'
import {
  FONT_SIZE_SPECS,
  FULL_MIN_GLASS_OPACITY,
  WINDOW_MATERIAL_MODES,
  WINDOW_TRANSPARENCY_DISABLED_ATTR,
  resolveWindowMaterialMode,
  windowCrystalSupported,
  windowMaterialSupported,
  windowTransparencyDisabled,
  type ThemePreference,
  type ThemeSettings,
  type WindowMaterialMode,
} from '../theme-settings.ts'
import {
  MAX_TERMINAL_OPACITY, MIN_TERMINAL_OPACITY, TERMINAL_PANE_MIN_SOLIDITY,
  TRANSPARENT_MIN_BLUR,
} from '../wallpaper.ts'
import type { createAppearanceRowStore } from './settings-store.ts'
import { cancelEclipseTransition, triggerEclipseTransition } from '../eclipse-fx.ts'
import { ColorSchemeTiles } from './ColorSchemeTiles.tsx'
import { EclipseToggle, measureEclipseSunOrigin } from './EclipseToggle.tsx'
import { ThemeLibrary } from './ThemeLibrary.tsx'
import { BackgroundEffectRow } from './BackgroundEffectRow.tsx'
import type { BackgroundEffectPreview } from './effect-presets.ts'
import { CursorEffectRow } from './CursorEffectRow.tsx'
import { MetallicPaintRow } from './MetallicPaintRow.tsx'
import { WallpaperRow } from './WallpaperRow.tsx'
import { sliderFillStyle } from './slider.ts'
import css from './AppearanceSection.module.css'

const TYPOGRAPHY_ADVANCED_KEY = 'dsh:typography-advanced'

function readTypographyAdvanced(): boolean {
  if (typeof localStorage === 'undefined') return false
  try {
    return localStorage.getItem(TYPOGRAPHY_ADVANCED_KEY) === '1'
  } catch {
    return false
  }
}

function writeTypographyAdvanced(open: boolean): void {
  if (typeof localStorage === 'undefined') return
  try {
    localStorage.setItem(TYPOGRAPHY_ADVANCED_KEY, open ? '1' : '0')
  } catch {
    /* ignore quota / private mode */
  }
}

/** Injected business face for the Appearance page. */
export interface AppearanceSectionInjected {
  /** Toggle the reversible rendering override. */
  setMinimalMode: (value: boolean) => void
  /** Allow startup responsiveness suggestions. */
  setMinimalModeSuggestions: (value: boolean) => void
  /** Switch the color-scheme preference. */
  setTheme: (id: ThemePreference) => void
  /** Assign a family to one color-scheme half. */
  setThemeHalf: (mode: 'light' | 'dark', id: string) => void
  /** Replace the durable custom-family list. */
  setCustomThemes: (families: ThemeFamily[]) => void
  /** Paint a transient draft family for live preview; null restores the stored theme. */
  previewTheme: (family: ThemeFamily | null) => void
  /** Persist glass-surface opacity. */
  setGlassOpacity: (value: number) => void
  /** Persist the terminal pane's own solidity (终端透明度). */
  setTerminalOpacity: (value: number) => void
  /** Persist the transparent-theme flag (透明主题). */
  setTransparentTheme: (value: boolean) => void
  /** Persist the window-acrylic flag (亚克力毛玻璃). */
  setWindowAcrylic: (value: boolean) => void
  /** Persist the window-crystal flag (水晶直透). */
  setWindowCrystal?: (value: boolean) => void
  /** Atomically select a 3-way native window material mode (`none | acrylic | crystal`). */
  setWindowMaterial?: (mode: WindowMaterialMode) => void
  /** Persist the sidebar-mask flag (隐藏侧栏遮罩). */
  setSidebarMask: (value: boolean) => void
  /** Persist wallpaper image, the two effect sliders, and/or the backdrop effect and its tunables. */
  setWallpaper: (
    patch: Partial<Pick<ThemeSettings,
      'wallpaperImage' | 'wallpaperBlur' | 'wallpaperPixelate' | 'backgroundEffect'
      | 'backgroundEffectColors' | 'backgroundEffectSpeed' | 'backgroundEffectCount'
      | 'backgroundEffectPreset' | 'backgroundEffectVariant' | 'skinWallpaperEnabled'
    >>,
  ) => void
  /** Preview a transient ambient-backdrop draft on the desktop; null restores durable settings. */
  previewBackgroundEffect?: (preview: BackgroundEffectPreview | null) => void
  /** Persist the pointer decoration: enabled flag, chosen effect, and tunables. */
  setCursorFx: (
    patch: Partial<Pick<ThemeSettings,
      'cursorEffectEnabled' | 'cursorEffect' | 'cursorEffectColors'
      | 'cursorEffectSpeed' | 'cursorEffectSize' | 'cursorEffectPreset'
    >>,
  ) => void
  /** Persist the button hover-sheen flag (按钮悬停光泽). */
  setMetallicPaint: (value: boolean) => void
  /** Persist desktop wallpaper source preferences. */
  setWallpaperSources?: (
    patch: Partial<Pick<ThemeSettings, 'wallpaperBingEnabled' | 'wallpaperCatalogUrls' | 'wallpaperSources'>>,
  ) => void
  /** Persist starred gallery items. */
  setWallpaperFavorites?: (patch: Pick<ThemeSettings, 'wallpaperFavorites'>) => void
  /** Persist typography extras. */
  setTypography: (
    patch: Partial<Pick<ThemeSettings,
      'fontFamilySans' | 'fontFamilyCode' | 'fontSizeInterface' | 'fontSizeCode'
      | 'fontFamilyComposer' | 'fontFamilyTerminal' | 'terminalFontSize'>>,
  ) => void
}

/** Full component props: runtime share + item render share + store share + locale seat + injected face. */
export type AppearanceSectionComponentProps =
  PropsRuntime<'settings.section'> & PropsRenderSlots<'settings.appearance.item'>
  & PropsStore<ReturnType<typeof createAppearanceRowStore>>
  & PropsLocale<'settings.theme'> & AppearanceSectionInjected

/**
 * Render the Appearance settings page.
 * @param props - composed slot props.
 * @returns the page tree.
 */
export function AppearanceSection({
  t,
  renderSlot,
  useStore,
  setMinimalMode,
  setMinimalModeSuggestions,
  setTheme,
  setThemeHalf,
  setCustomThemes,
  previewTheme,
  setGlassOpacity,
  setTerminalOpacity,
  setTransparentTheme,
  setWindowAcrylic,
  setWindowCrystal,
  setWindowMaterial,
  setSidebarMask,
  setWallpaper,
  previewBackgroundEffect,
  setCursorFx,
  setMetallicPaint,
  setWallpaperSources,
  setWallpaperFavorites,
  setTypography,
}: AppearanceSectionComponentProps) {
  const state = useStore(s => s)
  const {
    preference, resolvedMode, families, customThemes, activeLightThemeId, activeDarkThemeId,
    glassOpacity, terminalOpacity, transparentTheme, windowAcrylic, windowCrystal, sidebarMaskHidden,
    wallpaperImage, wallpaperBlur, wallpaperPixelate, wallpaperSources, wallpaperFavorites,
    backgroundEffect, backgroundEffectColors, backgroundEffectSpeed, backgroundEffectCount,
    backgroundEffectPreset, backgroundEffectVariant, cursorEffectEnabled, cursorEffect, cursorEffectColors,
    cursorEffectSpeed, cursorEffectSize, cursorEffectPreset, metallicPaintEnabled, fontFamilySans,
    fontFamilyCode, fontSizeInterface, fontSizeCode, fontFamilyComposer, fontFamilyTerminal, terminalFontSize,
  } = state
  const minimalMode = state.minimalMode === true
  const suggestions = state.minimalModeSuggestions !== false
  const effectiveWallpaperImage = state.effectiveWallpaperImage ?? ''
  const skinWallpaperImage = state.skinWallpaperImage ?? ''
  const skinWallpaperEnabled = state.skinWallpaperEnabled ?? true
  const [advanced, setAdvanced] = useState(readTypographyAdvanced)
  // The desktop preload marks supported windows once at startup, so a single
  // read is enough; browsers and unsupported systems simply never see it.
  const [acrylicSupported] = useState(windowMaterialSupported)
  const [crystalSupported] = useState(windowCrystalSupported)
  const [transparencyDisabled, setTransparencyDisabled] = useState(windowTransparencyDisabled)
  useEffect(() => {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return
    const root = document.documentElement
    const sync = (): void => {
      setTransparencyDisabled(windowTransparencyDisabled())
    }
    sync()
    const observer = new MutationObserver(sync)
    observer.observe(root, { attributes: true, attributeFilter: [WINDOW_TRANSPARENCY_DISABLED_ATTR] })
    return () => { observer.disconnect() }
  }, [])
  const windowMaterialMode = resolveWindowMaterialMode({ windowAcrylic, windowCrystal })
  const crystalActive = windowCrystal && !minimalMode
  const acrylicPausedByOs = windowMaterialMode === 'acrylic' && acrylicSupported && transparencyDisabled && !minimalMode
  const acrylicActive = !crystalActive && windowAcrylic && acrylicSupported && !transparencyDisabled && !minimalMode
  const nativeMaterialActive = crystalActive || acrylicActive
  const showWindowMaterial = acrylicSupported || crystalSupported || windowAcrylic || windowCrystal
  const openOsColorSettings = typeof window !== 'undefined'
    ? (window as { shell?: { openWindowsTransparencySettings?: () => Promise<boolean> } }).shell?.openWindowsTransparencySettings
    : undefined

  const selectWindowMaterial = (mode: WindowMaterialMode): void => {
    if (setWindowMaterial !== undefined) {
      setWindowMaterial(mode)
      return
    }
    if (mode === 'crystal') {
      setWindowCrystal?.(true)
      setWindowAcrylic(false)
    } else if (mode === 'acrylic') {
      setWindowCrystal?.(false)
      setWindowAcrylic(true)
    } else {
      setWindowCrystal?.(false)
      setWindowAcrylic(false)
    }
  }

  const eclipseBtnRef = useRef<HTMLButtonElement | null>(null)
  const handleSetTheme = useCallback((id: ThemePreference) => {
    const nextScheme: 'light' | 'dark' = id === 'system'
      ? (typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')
      : id
    if (nextScheme !== resolvedMode && !minimalMode) {
      triggerEclipseTransition({
        targetMode: nextScheme,
        origin: measureEclipseSunOrigin(eclipseBtnRef.current),
        minimalMode,
        immediateCommit: true,
        onCommitTheme: () => setTheme(id),
      })
    } else {
      cancelEclipseTransition()
      setTheme(id)
    }
  }, [setTheme, resolvedMode, minimalMode])

  const libraryActionsRef = useRef({ setThemeHalf, setCustomThemes, previewTheme })
  useLayoutEffect(() => {
    libraryActionsRef.current = { setThemeHalf, setCustomThemes, previewTheme }
  })
  const handleSetThemeHalf = useCallback((mode: 'light' | 'dark', id: string) => {
    libraryActionsRef.current.setThemeHalf(mode, id)
  }, [])
  const handleSetCustomThemes = useCallback((next: ThemeFamily[]) => {
    libraryActionsRef.current.setCustomThemes(next)
  }, [])
  const handlePreviewTheme = useCallback((family: ThemeFamily | null) => {
    libraryActionsRef.current.previewTheme(family)
  }, [])

  return (
    <SettingsPage className={css.page}>
      <SettingsPageHeader title={t('nav')} />
      <section className={css.block} aria-labelledby="appearance-minimal-heading">
        <div className={css.effectRow}>
          <div className={css.effectText}>
            <span id="appearance-minimal-heading" className={css.minimalRowTitle}>{t('minimal.title')}<InfoTip subject={t('minimal.title')} content={t('minimal.description')} /></span>
          </div>
          <Switch checked={minimalMode} aria-label={t('minimal.title')}
            onChange={event => { setMinimalMode(event.currentTarget.checked) }} />
        </div>
        <label className={css.field}>
          <span className={css.rowHead}>
            <span>{t('minimal.suggestions')}<InfoTip subject={t('minimal.suggestions')} content={t('minimal.suggestionsHint')} /></span>
            <Switch checked={suggestions} aria-label={t('minimal.suggestions')}
              onChange={event => { setMinimalModeSuggestions(event.currentTarget.checked) }} />
          </span>
        </label>
        {minimalMode && <p role="status" className={css.hint}>{t('minimal.paused')}</p>}
      </section>
      <section className={css.block} aria-labelledby="appearance-scheme-heading">
        <div className={css.rowHead}>
          <h2 id="appearance-scheme-heading" className={css.heading}>{t('scheme.title')}</h2>
          <EclipseToggle
            buttonRef={eclipseBtnRef}
            resolvedMode={resolvedMode}
            minimalMode={minimalMode}
            t={t}
            onToggle={setTheme}
          />
        </div>
        <ColorSchemeTiles preference={preference} t={t} setTheme={handleSetTheme} />
      </section>

      <section className={css.block} aria-labelledby="appearance-library-heading">
        <ThemeLibrary
          families={families}
          customThemes={customThemes}
          activeLightThemeId={activeLightThemeId}
          activeDarkThemeId={activeDarkThemeId}
          resolvedMode={resolvedMode}
          t={t}
          setThemeHalf={handleSetThemeHalf}
          setCustomThemes={handleSetCustomThemes}
          previewTheme={handlePreviewTheme}
        />
      </section>

      <WallpaperRow
        wallpaperImage={wallpaperImage}
        wallpaperBlur={wallpaperBlur}
        wallpaperPixelate={wallpaperPixelate}
        glassOpacity={glassOpacity}
        wallpaperSources={wallpaperSources}
        wallpaperFavorites={wallpaperFavorites}
        skinWallpaperImage={skinWallpaperImage}
        skinWallpaperEnabled={skinWallpaperEnabled}
        t={t}
        setWallpaper={setWallpaper}
        {...(setWallpaperSources === undefined ? {} : { setWallpaperSources })}
        {...(setWallpaperFavorites === undefined ? {} : { setWallpaperFavorites })}
      />

      <BackgroundEffectRow
        mode={resolvedMode}
        lightFamily={activeLightThemeId}
        backgroundEffect={backgroundEffect}
        backgroundEffectColors={backgroundEffectColors}
        backgroundEffectSpeed={backgroundEffectSpeed}
        backgroundEffectCount={backgroundEffectCount}
        backgroundEffectPreset={backgroundEffectPreset}
        backgroundEffectVariant={backgroundEffectVariant}
        wallpaperSet={effectiveWallpaperImage.length > 0}
        t={t}
        setWallpaper={setWallpaper}
        {...(previewBackgroundEffect === undefined ? {} : { previewBackgroundEffect })}
      />

      <CursorEffectRow
        cursorEffectEnabled={cursorEffectEnabled}
        cursorEffect={cursorEffect}
        cursorEffectColors={cursorEffectColors}
        cursorEffectSpeed={cursorEffectSpeed}
        cursorEffectSize={cursorEffectSize}
        cursorEffectPreset={cursorEffectPreset}
        t={t}
        setCursorFx={setCursorFx}
      />

      <MetallicPaintRow
        metallicPaintEnabled={metallicPaintEnabled}
        t={t}
        setMetallicPaint={setMetallicPaint}
      />

      <section className={css.block} aria-labelledby="appearance-glass-heading">
        <div className={css.rowHead}>
          <h2 id="appearance-glass-heading" className={css.heading}>{t('glass.title')}<InfoTip subject={t('glass.title')} content={t('glass.description')} /></h2>
          <div className={css.headActions}>
            <span className={css.value}>{glassOpacity}%</span>
            <Button type="button" variant="ghost" size="sm" onClick={() => { setGlassOpacity(DEFAULT_GLASS_OPACITY) }}>
              {t('reset')}
            </Button>
          </div>
        </div>
        <input
          type="range"
          className={css.slider}
          min={FULL_MIN_GLASS_OPACITY}
          max={MAX_GLASS_OPACITY}
          step={1}
          value={glassOpacity}
          style={sliderFillStyle(glassOpacity, FULL_MIN_GLASS_OPACITY, MAX_GLASS_OPACITY)}
          aria-valuemin={FULL_MIN_GLASS_OPACITY}
          aria-valuemax={MAX_GLASS_OPACITY}
          aria-valuenow={glassOpacity}
          aria-label={t('glass.title')}
          disabled={transparentTheme && effectiveWallpaperImage !== '' && !nativeMaterialActive}
          onChange={(event) => { setGlassOpacity(Number(event.currentTarget.value)) }}
        />
        <label className={css.field}>
          <span className={css.rowHead}>
            <span>{t('glass.terminal')}<InfoTip subject={t('glass.terminal')} content={t('glass.terminalHint')} /></span>
            <span className={css.value}>{terminalOpacity}%</span>
          </span>
          <input
            type="range"
            className={css.slider}
            min={MIN_TERMINAL_OPACITY}
            max={MAX_TERMINAL_OPACITY}
            step={GLASS_OPACITY_STEP}
            value={terminalOpacity}
            style={sliderFillStyle(terminalOpacity, MIN_TERMINAL_OPACITY, MAX_TERMINAL_OPACITY)}
            aria-valuemin={MIN_TERMINAL_OPACITY}
            aria-valuemax={MAX_TERMINAL_OPACITY}
            aria-valuenow={terminalOpacity}
            aria-label={t('glass.terminal')}
            onChange={(event) => { setTerminalOpacity(Number(event.currentTarget.value)) }}
          />
        </label>
        {effectiveWallpaperImage === '' && backgroundEffect !== 'gradient' && !nativeMaterialActive
          ? <p className={css.hint}>{t('glass.terminalNeedsBackdrop')}</p>
          : terminalOpacity < TERMINAL_PANE_MIN_SOLIDITY
            ? <p className={css.hint}>{t('glass.terminalDeepHint')}</p>
            : null}
        <label className={css.switchRow}>
          <span>{t('glass.transparent')}<InfoTip subject={t('glass.transparent')} content={t('glass.transparentHint')} /></span>
          <Switch
            checked={transparentTheme}
            aria-label={t('glass.transparent')}
            onChange={(event) => { setTransparentTheme(event.currentTarget.checked) }}
          />
        </label>
        {transparentTheme && nativeMaterialActive
          ? <p className={css.hint}>{t('glass.transparentPausedByAcrylic')}</p>
          : transparentTheme && effectiveWallpaperImage === ''
            ? <p className={css.hint}>{t('glass.transparentNeedsWallpaper')}</p>
            : transparentTheme && wallpaperBlur < TRANSPARENT_MIN_BLUR
              ? <p className={css.hint}>{t('glass.transparentBlurHint')}</p>
              : null}
        {showWindowMaterial && (
          <div className={css.field}>
            <span className={css.rowHead}>
              <span>{t('glass.windowMaterial')}<InfoTip subject={t('glass.windowMaterial')} content={t('glass.windowMaterialHint')} /></span>
            </span>
            <div className={css.cubeRow} role="group" aria-label={t('glass.windowMaterial')}>
              {WINDOW_MATERIAL_MODES.map((mode) => {
                const selected = windowMaterialMode === mode
                const disabled = (mode === 'acrylic' && !acrylicSupported) || (mode === 'crystal' && !crystalSupported)
                const labelKey = mode === 'none'
                  ? 'glass.windowMaterial.none'
                  : mode === 'acrylic'
                    ? 'glass.windowMaterial.acrylic'
                    : 'glass.windowMaterial.crystal'
                return (
                  <button
                    key={mode}
                    type="button"
                    className={clsx(css.materialTile, selected && css.selected)}
                    aria-pressed={selected}
                    disabled={disabled}
                    onClick={() => { selectWindowMaterial(mode) }}
                  >
                    {mode === 'acrylic' && acrylicPausedByOs && (
                      <span className={css.pausedDot} aria-hidden="true" />
                    )}
                    <span>{t(labelKey)}</span>
                  </button>
                )
              })}
            </div>
            {acrylicPausedByOs
              ? (
                  <div className={css.materialNotice} role="status">
                    <div className={css.materialNoticeBody}>
                      <svg className={css.materialNoticeIcon} viewBox="0 0 16 16" fill="none" aria-hidden="true">
                        <circle cx="8" cy="8" r="6.5" stroke="currentColor" strokeWidth="1.35" />
                        <path d="M8 4.8V8.4" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
                        <circle cx="8" cy="11.1" r="0.85" fill="currentColor" />
                      </svg>
                      <p className={css.materialNoticeText}>{t('glass.windowAcrylicSystemDisabled')}</p>
                    </div>
                    {typeof openOsColorSettings === 'function' && (
                      <button
                        type="button"
                        className={css.materialNoticeAction}
                        onClick={() => { void openOsColorSettings() }}
                      >
                        {t('glass.openWindowsColorSettings')}
                      </button>
                    )}
                  </div>
                )
              : null}
          </div>
        )}
        <label className={css.switchRow}>
          <span>{t('glass.sidebarMask')}<InfoTip subject={t('glass.sidebarMask')} content={t('glass.sidebarMaskHint')} /></span>
          <Switch
            checked={sidebarMaskHidden}
            aria-label={t('glass.sidebarMask')}
            onChange={(event) => { setSidebarMask(event.currentTarget.checked) }}
          />
        </label>
      </section>

      <section className={css.block} aria-labelledby="appearance-type-heading">
        <div className={css.rowHead}>
          <h2 id="appearance-type-heading" className={css.heading}>{t('type.title')}</h2>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => {
              setTypography({
                fontFamilySans: '',
                fontFamilyCode: '',
                fontSizeInterface: DEFAULT_INTERFACE_FONT_SIZE,
                fontSizeCode: DEFAULT_CODE_FONT_SIZE,
                fontFamilyComposer: '',
                fontFamilyTerminal: '',
                terminalFontSize: FONT_SIZE_SPECS.terminal.default,
              })
            }}
          >
            {t('reset')}
          </Button>
        </div>

        <label className={css.field}>
          <span>{t('type.interface')}<InfoTip subject={t('type.interface')} content={t('type.interfaceHint')} /></span>
          <Input
            value={fontFamilySans}
            placeholder={t('type.placeholder')}
            onChange={(event) => { setTypography({ fontFamilySans: event.currentTarget.value }) }}
          />
        </label>
        <label className={css.field}>
          <span>{t('type.size')}</span>
          <input
            type="range"
            className={css.slider}
            min={MIN_INTERFACE_FONT_SIZE}
            max={MAX_INTERFACE_FONT_SIZE}
            step={1}
            value={fontSizeInterface}
            style={sliderFillStyle(fontSizeInterface, MIN_INTERFACE_FONT_SIZE, MAX_INTERFACE_FONT_SIZE)}
            aria-label={t('type.size')}
            onChange={(event) => { setTypography({ fontSizeInterface: Number(event.currentTarget.value) }) }}
          />
          <span className={css.value}>{fontSizeInterface}{t('fontSize.unit')}</span>
        </label>
        <label className={css.field}>
          <span>{t('type.code')}<InfoTip subject={t('type.code')} content={t('type.codeHint')} /></span>
          <Input
            value={fontFamilyCode}
            placeholder={t('type.placeholder')}
            onChange={(event) => { setTypography({ fontFamilyCode: event.currentTarget.value }) }}
          />
        </label>
        <label className={css.field}>
          <span>{t('type.sizeCode')}</span>
          <input
            type="range"
            className={css.slider}
            min={MIN_CODE_FONT_SIZE}
            max={MAX_CODE_FONT_SIZE}
            step={1}
            value={fontSizeCode}
            style={sliderFillStyle(fontSizeCode, MIN_CODE_FONT_SIZE, MAX_CODE_FONT_SIZE)}
            aria-label={t('type.sizeCode')}
            onChange={(event) => { setTypography({ fontSizeCode: Number(event.currentTarget.value) }) }}
          />
          <span className={css.value}>{fontSizeCode}{t('fontSize.unit')}</span>
        </label>

        <Button
          type="button"
          variant="ghost"
          size="sm"
          className={css.disclosureButton}
          icon={advanced ? <IconChevronDownOutline14 /> : <IconChevronRightOutline14 />}
          aria-expanded={advanced}
          onClick={() => { setAdvanced(!advanced); writeTypographyAdvanced(!advanced) }}
        >
          {t('type.advanced')}
        </Button>
        {advanced ? (
          <div className={css.advanced}>
            <label className={css.field}>
              <span>{t('type.composer')}<InfoTip subject={t('type.composer')} content={t('type.composerHint')} /></span>
              <Input
                value={fontFamilyComposer}
                placeholder={t('type.placeholder')}
                onChange={(event) => { setTypography({ fontFamilyComposer: event.currentTarget.value }) }}
              />
                </label>
            <label className={css.field}>
              <span>{t('type.terminal')}<InfoTip subject={t('type.terminal')} content={t('type.terminalHint')} /></span>
              <Input
                value={fontFamilyTerminal}
                placeholder={t('type.placeholder')}
                onChange={(event) => { setTypography({ fontFamilyTerminal: event.currentTarget.value }) }}
              />
                </label>
            <label className={css.field}>
              <span>{t('type.sizeTerminal')}</span>
              <input
                type="range"
                className={css.slider}
                min={FONT_SIZE_SPECS.terminal.min}
                max={FONT_SIZE_SPECS.terminal.max}
                step={1}
                value={terminalFontSize}
                style={sliderFillStyle(terminalFontSize, FONT_SIZE_SPECS.terminal.min, FONT_SIZE_SPECS.terminal.max)}
                aria-label={t('type.sizeTerminal')}
                onChange={(event) => { setTypography({ terminalFontSize: Number(event.currentTarget.value) }) }}
              />
              <span className={css.value}>{terminalFontSize}{t('fontSize.unit')}</span>
            </label>
          </div>
        ) : null}
      </section>

      {/* Feature-owned appearance rows (typing effects, …) stack last; each
          row draws its own title/description, so wrap them in a matching card. */}
      <div className={css.slotCard}>
        {renderSlot('settings.appearance.item', {})}
      </div>
    </SettingsPage>
  )
}
