/**
 * Appearance background-effect row: the ambient "flowing gradient" switch
 * plus a settings-gear entry that opens the scheme dialog (preset schemes
 * or a custom scheme). The stored values survive a wallpaper being set —
 * the image always wins — and the effect resumes when the image is cleared.
 */
import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react'
import { InfoTip,
  Button, IconSettingsOutline16, Modal, SettingsSelect, Switch, Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import {
  BACKGROUND_EFFECT_COLOR_SLOTS, BACKGROUND_EFFECT_VARIANTS,
  GRADIENT_PREVIEW_MAX_PIXELS,
  MAX_BACKGROUND_EFFECT_COUNT,
  MAX_BACKGROUND_EFFECT_SPEED, MIN_BACKGROUND_EFFECT_COUNT,
  MIN_BACKGROUND_EFFECT_SPEED,
  createAmbientFluidRenderer,
  sanitizeBackgroundEffectColors,
  type AmbientFluidRenderer,
} from '../wallpaper.ts'
import { DEFAULT_THEME_SETTINGS, lowPowerGpu, type ThemeSettings } from '../theme-settings.ts'
import type { ThemeKey } from './locales.ts'
import {
  EFFECT_PRESETS, effectPalette, effectPreset, effectSchemeSwatchBackground,
  type BackgroundEffectPreview, type EffectScheme,
} from './effect-presets.ts'
import { sliderFillStyle } from './slider.ts'
import type { SetWallpaper } from './WallpaperRow.tsx'
import css from './AppearanceSection.module.css'

/** Theme tokens backing the seven color slots, in slot order. */
const SLOT_TOKENS = [
  '--dsw-specific-gradient-start',
  '--dsw-specific-gradient-end',
  '--dsw-specific-gradient-1',
  '--dsw-specific-gradient-2',
  '--dsw-specific-gradient-3',
  '--dsw-specific-gradient-4',
  '--dsw-specific-gradient-5',
] as const

/** Inline override variables the same slots write (mirrors wallpaper.css). */
const SLOT_VARS = [
  '--dsh-gradient-start',
  '--dsh-gradient-end',
  '--dsh-gradient-1',
  '--dsh-gradient-2',
  '--dsh-gradient-3',
  '--dsh-gradient-4',
  '--dsh-gradient-5',
] as const

/** Draft edited inside the dialog: scheme id plus its tunables. */
interface SchemeDraft extends EffectScheme {
  preset: ThemeSettings['backgroundEffectPreset']
}

/**
 * Resolve a theme token to a `#rrggbb` for the color input: the alias chain
 * ends at a static hex token, so chase var() hops until a literal lands.
 * @param name - custom-property name on `body`.
 * @returns a hex color, or a neutral fallback off-DOM.
 */
function resolvedTokenColor(name: string): string {
  if (typeof getComputedStyle !== 'function' || typeof document === 'undefined') return '#808080'
  let value = getComputedStyle(document.body).getPropertyValue(name).trim()
  for (let hop = 0; hop < 4; hop += 1) {
    const inner = /^var\((--[\w-]+)\)$/.exec(value)?.[1]
    if (inner === undefined) break
    value = getComputedStyle(document.body).getPropertyValue(inner).trim()
  }
  return /^#[0-9a-f]{6}$/i.test(value) ? value : '#808080'
}

/** Inline `--dsh-gradient-*` variables a color-slot list writes. */
function overrideVars(colors: readonly string[]): CSSProperties {
  return Object.fromEntries(
    colors
      .map((color, index) => [SLOT_VARS[index] ?? '', color] as const)
      .filter(([name, color]) => name.length > 0 && color.length > 0),
  )
}

/**
 * Mini gradient strip for a scheme card: all 5 bloom radials plus the base
 * wash, mixing preset hexes with theme-token var() references.
 */
function schemeSwatchStyle(colors: readonly string[]): CSSProperties {
  return { background: effectSchemeSwatchBackground(colors) }
}

/**
 * Scheme dialog: preset cards carry color bundles only — speed, count, and
 * the bloom variant stay user-adjustable for every scheme. Editing a color
 * slot or tunable marks the scheme custom. Live edits preview directly on
 * the desktop backdrop; Save writes the draft as one settings patch and
 * Cancel/Close reverts cleanly.
 * @param props - open state, stored values, dialog callbacks, copy.
 * @returns the settings modal.
 */
function BackgroundEffectModal({ open, values, mode, lightFamily, onClose, onSave, previewBackgroundEffect, t }: {
  mode: 'light' | 'dark'
  lightFamily: string
  open: boolean
  values: SchemeDraft
  onClose: () => void
  onSave: (draft: SchemeDraft) => void
  previewBackgroundEffect?: (preview: BackgroundEffectPreview | null) => void
  t: (key: ThemeKey) => string
}) {
  const [draft, setDraft] = useState<SchemeDraft>(values)
  const [wasOpen, setWasOpen] = useState(open)
  if (open && !wasOpen) {
    setWasOpen(true)
    setDraft(values)
  } else if (!open && wasOpen) {
    setWasOpen(false)
  }
  const palette = effectPalette(draft.preset, draft.colors, mode, lightFamily)
  const latestPreviewRef = useRef(previewBackgroundEffect)
  latestPreviewRef.current = previewBackgroundEffect
  const previewCanvasRef = useRef<HTMLCanvasElement>(null)
  const previewEngineRef = useRef<AmbientFluidRenderer | null>(null)

  // Mirror the open modal's live draft onto the desktop backdrop without
  // persisting; closing or unmounting clears the transient preview.
  useEffect(() => {
    if (!open) {
      latestPreviewRef.current?.(null)
      return
    }
    latestPreviewRef.current?.({
      backgroundEffect: 'gradient',
      backgroundEffectPreset: draft.preset,
      backgroundEffectColors: draft.colors,
      backgroundEffectSpeed: draft.speed,
      backgroundEffectCount: draft.count,
      backgroundEffectVariant: draft.variant,
    })
  }, [open, draft.preset, draft.colors, draft.speed, draft.count, draft.variant])

  // Drive the settings preview with the exact same ambient fluid renderer
  // (`<= 46,080 px @ 30 FPS`) as the live desktop backdrop; tear down cleanly on close.
  useEffect(() => {
    if (!open) {
      previewEngineRef.current?.destroy()
      previewEngineRef.current = null
      return
    }
    const canvas = previewCanvasRef.current
    if (canvas === null) return
    const config = {
      variant: draft.variant,
      count: draft.count,
      speed: draft.speed / 100,
      customColors: palette.colors,
      isDark: mode === 'dark',
    }
    if (previewEngineRef.current === null) {
      previewEngineRef.current = createAmbientFluidRenderer(canvas, config, {
        maxPixels: GRADIENT_PREVIEW_MAX_PIXELS,
        stepMs: 33,
        preview: true,
        canvasId: 'dsh-gradient-preview-canvas',
      })
    } else {
      previewEngineRef.current.update(config)
    }
  }, [open, draft.variant, draft.count, draft.speed, palette.colors, mode])

  useEffect(() => () => {
    previewEngineRef.current?.destroy()
    previewEngineRef.current = null
    latestPreviewRef.current?.(null)
  }, [])

  const markCustom = { preset: 'custom' as const }
  const setColor = (index: number, color: string): void => {
    setDraft((current) => {
      const colors = Array.from(
        { length: BACKGROUND_EFFECT_COLOR_SLOTS },
        (_, slot) => current.colors[slot] ?? '',
      )
      colors[index] = color
      const nextCount = index >= 2 && (index - 2) >= current.count ? index - 1 : current.count
      return { ...current, ...markCustom, colors, count: nextCount }
    })
  }
  const slotLabel = (index: number): string => {
    if (index === 0) return t('effect.colorStart')
    if (index === 1) return t('effect.colorEnd')
    return `${t('effect.colorBloom')} ${index - 1}`
  }

  const custom = draft.preset === 'custom' || effectPreset(draft.preset) === undefined
  const baseSlots = SLOT_TOKENS.slice(0, 2)
  const bloomSlots = SLOT_TOKENS.slice(2)
  return (
    <Modal
      open={open}
      onClose={onClose}
      title={t('effect.title')}
      description={t('effect.dialogDesc')}
      closeLabel={t('effect.close')}
      footer={(
        <div className={css.effectFooter}>
          <Button
            type="button"
            variant="outline"
            onClick={() => {
              setDraft({
                preset: DEFAULT_THEME_SETTINGS.backgroundEffectPreset,
                colors: [...DEFAULT_THEME_SETTINGS.backgroundEffectColors],
                speed: DEFAULT_THEME_SETTINGS.backgroundEffectSpeed,
                count: DEFAULT_THEME_SETTINGS.backgroundEffectCount,
                variant: DEFAULT_THEME_SETTINGS.backgroundEffectVariant,
              })
            }}
          >
            {t('reset')}
          </Button>
          <span className={css.effectFooterSpacer} />
          <Button type="button" variant="outline" onClick={onClose}>{t('effect.cancel')}</Button>
          <Button type="button" variant="primary" onClick={() => { onSave(draft) }}>{t('effect.save')}</Button>
        </div>
      )}
    >
      <div className={css.effectDialog}>
        <div
          id="dsh-gradient-preview"
          className={css.effectPreview}
          data-variant={draft.variant}
          data-count={draft.count}
          style={{
            ...overrideVars(palette.colors),
            '--dsh-gradient-speed': `${draft.speed / 100}`,
          } as CSSProperties}
          role="img"
          aria-label={t('effect.gradient')}
        >
          <canvas ref={previewCanvasRef} id="dsh-gradient-preview-canvas" aria-hidden="true" />
        </div>
        <div className={css.schemeGrid} role="radiogroup" aria-label={t('effect.scheme')}>
          {EFFECT_PRESETS.map(preset => (
            <button
              key={preset.id}
              type="button"
              role="radio"
              aria-checked={draft.preset === preset.id}
              className={css.schemeCard}
              data-active={draft.preset === preset.id || undefined}
              onClick={() => {
                setDraft(current => ({ ...current, preset: preset.id, colors: [...preset.colors] }))
              }}
            >
              <span
                className={css.schemeSwatch}
                style={schemeSwatchStyle(effectPalette(preset.id, preset.colors, mode, lightFamily).colors)}
              />
              <span className={css.schemeName}>{t(`effect.preset.${preset.id}`)}</span>
            </button>
          ))}
          <button
            type="button"
            role="radio"
            aria-checked={custom}
            className={css.schemeCard}
            data-active={custom || undefined}
            onClick={() => { setDraft(current => ({ ...current, preset: 'custom' })) }}
          >
            <span className={css.schemeSwatch} style={schemeSwatchStyle(palette.colors)} />
            <span className={css.schemeName}>{t('effect.preset.custom')}</span>
          </button>
        </div>
        <div className={css.effectCustom}>
          <div className={css.effectSwatchPanel} role="group" aria-label={t('effect.colors')}>
            <div className={css.effectSwatchGroup}>
              <span className={css.effectSwatchGroupLabel}>{t('effect.baseColors')} ({baseSlots.length})</span>
              <div className={css.effectSwatches}>
                {baseSlots.map((token, index) => (
                  <input
                    key={token}
                    type="color"
                    className={css.effectSwatch}
                    value={draft.colors[index] || palette.colors[index] || resolvedTokenColor(token)}
                    title={slotLabel(index)}
                    aria-label={slotLabel(index)}
                    onChange={(event) => { setColor(index, event.currentTarget.value) }}
                  />
                ))}
              </div>
            </div>
            <span className={css.effectSwatchDivider} aria-hidden="true" />
            <div className={css.effectSwatchGroup}>
              <span className={css.effectSwatchGroupLabel}>
                {t('effect.bloomColors')} ({draft.count}/{MAX_BACKGROUND_EFFECT_COUNT})
              </span>
              <div className={css.effectSwatches}>
                {bloomSlots.map((token, bloomIndex) => {
                  const index = bloomIndex + 2
                  const inactive = bloomIndex >= draft.count
                  return (
                    <input
                      key={token}
                      type="color"
                      className={css.effectSwatch}
                      data-inactive={inactive ? 'true' : undefined}
                      value={draft.colors[index] || palette.colors[index] || resolvedTokenColor(token)}
                      title={inactive ? `${slotLabel(index)} (${t('effect.inactiveSlot')})` : slotLabel(index)}
                      aria-label={slotLabel(index)}
                      onChange={(event) => { setColor(index, event.currentTarget.value) }}
                    />
                  )
                })}
              </div>
            </div>
          </div>
          <label className={css.field}>
            <span className={css.rowHead}>
              <span>{t('effect.speed')}</span>
              <span className={css.value}>{draft.speed}%</span>
            </span>
            <input
              type="range"
              className={css.slider}
              min={MIN_BACKGROUND_EFFECT_SPEED}
              max={MAX_BACKGROUND_EFFECT_SPEED}
              step={10}
              value={draft.speed}
              style={sliderFillStyle(draft.speed, MIN_BACKGROUND_EFFECT_SPEED, MAX_BACKGROUND_EFFECT_SPEED)}
              aria-valuemin={MIN_BACKGROUND_EFFECT_SPEED}
              aria-valuemax={MAX_BACKGROUND_EFFECT_SPEED}
              aria-valuenow={draft.speed}
              aria-label={t('effect.speed')}
              onChange={(event) => {
                const speed = Number(event.currentTarget.value)
                setDraft(current => ({ ...current, ...markCustom, speed }))
              }}
            />
          </label>
          <label className={css.field}>
            <span className={css.rowHead}>
              <span>{t('effect.count')}</span>
              <span className={css.value}>{draft.count}</span>
            </span>
            <input
              type="range"
              className={css.slider}
              min={MIN_BACKGROUND_EFFECT_COUNT}
              max={MAX_BACKGROUND_EFFECT_COUNT}
              step={1}
              value={draft.count}
              style={sliderFillStyle(draft.count, MIN_BACKGROUND_EFFECT_COUNT, MAX_BACKGROUND_EFFECT_COUNT)}
              aria-valuemin={MIN_BACKGROUND_EFFECT_COUNT}
              aria-valuemax={MAX_BACKGROUND_EFFECT_COUNT}
              aria-valuenow={draft.count}
              aria-label={t('effect.count')}
              onChange={(event) => {
                const count = Number(event.currentTarget.value)
                setDraft(current => ({ ...current, ...markCustom, count }))
              }}
            />
          </label>
          <label className={css.field}>
            {t('effect.variant')}
            <SettingsSelect
              variant="block"
              aria-label={t('effect.variant')}
              value={draft.variant}
              options={BACKGROUND_EFFECT_VARIANTS.map(variant => ({
                id: variant,
                label: t(`effect.variant.${variant}`),
              }))}
              onChange={(id) => {
                const variant = id as ThemeSettings['backgroundEffectVariant']
                setDraft(current => ({ ...current, ...markCustom, variant }))
              }}
            />
          </label>
        </div>
      </div>
    </Modal>
  )
}

/**
 * Render the background-effect row: title/description, a settings-gear that
 * opens the scheme dialog, and the enable Switch.
 * @param props - stored effect values, whether a wallpaper currently covers
 *   the effect, copy, and the backdrop write callback.
 * @returns the background-effect block.
 */
export function BackgroundEffectRow({
  mode,
  lightFamily,
  backgroundEffect,
  backgroundEffectColors,
  backgroundEffectSpeed,
  backgroundEffectCount,
  backgroundEffectPreset,
  backgroundEffectVariant,
  wallpaperSet,
  t,
  setWallpaper,
  previewBackgroundEffect,
}: {
  mode: 'light' | 'dark'
  lightFamily: string
  backgroundEffect: ThemeSettings['backgroundEffect']
  backgroundEffectColors: readonly string[]
  backgroundEffectSpeed: number
  backgroundEffectCount: number
  backgroundEffectPreset: ThemeSettings['backgroundEffectPreset']
  backgroundEffectVariant: ThemeSettings['backgroundEffectVariant']
  wallpaperSet: boolean
  t: (key: ThemeKey) => string
  setWallpaper: SetWallpaper
  previewBackgroundEffect?: (preview: BackgroundEffectPreview | null) => void
}) {
  const gradient = backgroundEffect === 'gradient'
  // Defer the preview and its computed palette until first use. A closed
  // dialog stays mounted long enough for Modal to own its exit transition.
  const [open, setOpen] = useState<boolean>()
  const values: SchemeDraft = {
    preset: backgroundEffectPreset,
    colors: sanitizeBackgroundEffectColors(backgroundEffectColors),
    speed: backgroundEffectSpeed,
    count: backgroundEffectCount,
    variant: backgroundEffectVariant,
  }
  const handleClose = useCallback(() => {
    previewBackgroundEffect?.(null)
    setOpen(false)
  }, [previewBackgroundEffect])
  const handleSave = useCallback((draft: SchemeDraft) => {
    setWallpaper({
      // Saving the scheme is an explicit "apply": turn the layer on so
      // the configured dynamic background actually shows on the page.
      backgroundEffect: 'gradient',
      backgroundEffectPreset: draft.preset,
      backgroundEffectColors: [...draft.colors],
      backgroundEffectSpeed: draft.speed,
      backgroundEffectCount: draft.count,
      backgroundEffectVariant: draft.variant,
    })
    previewBackgroundEffect?.(null)
    setOpen(false)
  }, [previewBackgroundEffect, setWallpaper])
  return (
    <section className={css.block} aria-labelledby="appearance-effect-heading">
      <div className={css.effectRow}>
        <div className={css.effectText}>
          <h2 id="appearance-effect-heading" className={css.rowTitle}>{t('effect.title')}<InfoTip subject={t('effect.title')} content={t('effect.description')} /></h2>
          {wallpaperSet && gradient ? (
            <p className={css.hint}>{t('effect.pausedByWallpaper')}</p>
          ) : null}
          {lowPowerGpu() ? <p className={css.hint}>{t('effect.lowPowerGpu')}</p> : null}
        </div>
        <div className={css.effectActions}>
          <Tooltip label={t('effect.configure')} side="top" delayMs={500}>
            <button
              type="button"
              className={css.settingsButton}
              aria-label={t('effect.configure')}
              onClick={() => { setOpen(true) }}
            >
              <IconSettingsOutline16 size={16} />
            </button>
          </Tooltip>
          <Switch
            checked={gradient}
            aria-label={t('effect.gradient')}
            onChange={(event) => {
              setWallpaper({ backgroundEffect: event.currentTarget.checked ? 'gradient' : 'none' })
            }}
          />
        </div>
      </div>
      {open !== undefined && <BackgroundEffectModal
        open={open}
        values={values}
        mode={mode}
        lightFamily={lightFamily}
        {...(previewBackgroundEffect === undefined ? {} : { previewBackgroundEffect })}
        onClose={handleClose}
        onSave={handleSave}
        t={t}
      />}
    </section>
  )
}
