/**
 * Named ambient-gradient color schemes offered by the Appearance backdrop
 * dialog. A preset is only a color bundle — speed, bloom count, and the
 * bloom variant stay user-adjustable whatever scheme is selected. Color
 * slots left empty fall back to the theme's `--dsw-specific-gradient-*`
 * tokens, so presets keep adapting to light/dark through the base wash.
 */

import { DEFAULT_FAMILY_ID } from '../theme-family.ts'
import { AURORA_BACKGROUND_EFFECT_COLORS, type BackgroundEffect, type ThemeSettings } from '../theme-settings.ts'

/** Transient ambient-backdrop draft previewed on the desktop before save. */
export interface BackgroundEffectPreview {
  readonly backgroundEffect: BackgroundEffect
  readonly backgroundEffectPreset: ThemeSettings['backgroundEffectPreset']
  readonly backgroundEffectColors: readonly string[]
  readonly backgroundEffectSpeed: number
  readonly backgroundEffectCount: number
  readonly backgroundEffectVariant: ThemeSettings['backgroundEffectVariant']
}

/** Tunables the dialog draft carries (and the runtime consumes). */
export interface EffectScheme {
  /** Color overrides per slot; `''` keeps the theme token. */
  colors: readonly string[]
  /** Flow speed percent. */
  speed: number
  /** Visible bloom count. */
  count: number
  /** Bloom shape variant. */
  variant: ThemeSettings['backgroundEffectVariant']
}

interface EffectPalette {
  readonly colors: readonly string[]
}

/** One selectable preset: a stable id plus the color bundle it writes. */
export interface EffectPreset extends EffectPalette {
  /** Persisted `backgroundEffectPreset` value. */
  id: ThemeSettings['backgroundEffectPreset']
  /** Light presentation only. The persisted bundle stays portable across modes. */
  light?: EffectPalette
}

/** The theme-token palette (all slots empty). */
export const DEFAULT_EFFECT_PRESET: EffectPreset = {
  id: 'default',
  colors: [],
}

/**
 * Built-in high-aesthetic fluid palettes. `default` follows the active theme's
 * calibrated `--dsw-specific-gradient-*` tokens; `aurora` shares its single
 * source of truth with `AURORA_BACKGROUND_EFFECT_COLORS` in `theme-settings.ts`.
 */
export const EFFECT_PRESETS: readonly EffectPreset[] = [
  DEFAULT_EFFECT_PRESET,
  {
    id: 'aurora',
    colors: AURORA_BACKGROUND_EFFECT_COLORS,
    light: { colors: ['#f3f8ff', '#e0eaff', '#34d399', '#22d3ee', '#a78bfa', '#4ade80', '#38bdf8'] },
  },
  {
    id: 'sunset',
    colors: ['', '', '#f97316', '#f43f5e', '#c084fc', '#fbbf24', '#fb7185'],
    light: { colors: ['#fff5e8', '#ffebf0', '#f97316', '#f43f5e', '#c084fc', '#fbbf24', '#fb7185'] },
  },
  {
    id: 'ocean',
    colors: ['', '', '#0ea5e9', '#14b8a6', '#3b82f6', '#06b6d4', '#6366f1'],
    light: { colors: ['#eefcff', '#dce8ff', '#0ea5e9', '#14b8a6', '#3b82f6', '#06b6d4', '#6366f1'] },
  },
  {
    id: 'sakura',
    colors: ['', '', '#f472b6', '#c084fc', '#fb7185', '#f9a8d4', '#93c5fd'],
    light: { colors: ['#fff4f6', '#f3ebff', '#f472b6', '#c084fc', '#fb7185', '#f9a8d4', '#93c5fd'] },
  },
]

/**
 * Resolve a stored scheme id to its preset; `custom` and unknown ids have
 * no bundle (the stored colors are used as-is).
 */
export function effectPreset(id: string): EffectPreset | undefined {
  return EFFECT_PRESETS.find(preset => preset.id === id)
}

/** Match the stored colors too so imported or hand-edited settings always take precedence. */
export function effectPalette(id: string, colors: readonly string[], mode: 'light' | 'dark', lightFamily: string): EffectPalette {
  const preset = effectPreset(id)
  if (mode === 'light' && lightFamily === DEFAULT_FAMILY_ID && preset?.light
    && colors.length === preset.colors.length && colors.every((color, i) => color === preset.colors[i])) {
    return preset.light
  }
  return { colors }
}

/**
 * Build the 7-slot CSS `background` value for a preset or custom scheme card:
 * all 5 bloom radial spots layered over the 40° base-start → base-end wash,
 * substituting theme `--dsw-specific-gradient-*` tokens for empty slots.
 */
export function effectSchemeSwatchBackground(colors: readonly string[]): string {
  const slot = (index: number, token: string): string => {
    const color = colors[index] ?? ''
    return color !== '' ? color : `var(${token})`
  }
  return [
    `radial-gradient(circle at 16% 68%, ${slot(2, '--dsw-specific-gradient-1')} 0%, transparent 52%)`,
    `radial-gradient(circle at 38% 30%, ${slot(3, '--dsw-specific-gradient-2')} 0%, transparent 48%)`,
    `radial-gradient(circle at 58% 72%, ${slot(4, '--dsw-specific-gradient-3')} 0%, transparent 50%)`,
    `radial-gradient(circle at 78% 32%, ${slot(5, '--dsw-specific-gradient-4')} 0%, transparent 48%)`,
    `radial-gradient(circle at 90% 74%, ${slot(6, '--dsw-specific-gradient-5')} 0%, transparent 48%)`,
    `linear-gradient(40deg, ${slot(0, '--dsw-specific-gradient-start')}, ${slot(1, '--dsw-specific-gradient-end')})`,
  ].join(', ')
}
