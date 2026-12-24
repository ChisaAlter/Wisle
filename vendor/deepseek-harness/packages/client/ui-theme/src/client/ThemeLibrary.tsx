/**
 * Theme-family grid: split-preview cards, create / import / duplicate /
 * delete, and the live-previewing editor.
 */
import { memo, useEffect, useRef, useState, type CSSProperties } from 'react'
import clsx from 'clsx'
import {
  Button, IconCopyOutline16, IconEditOutline16,
  IconRightUpOutline14, IconTrashOutline16, Modal, Toast, writeClipboard,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import { getReservedThemeIds } from '../builtin-families.ts'
import { deriveThemePreview } from '../derive.ts'
import { DEEPSEEK_SOLID_SURFACES } from '../optical-material.ts'
import {
  DEFAULT_FAMILY_ID, duplicateThemeFamily, normalizeImportedThemeFamily,
  parseThemeFamilyJson, replaceCustomTheme, serializeThemeFamily,
  type ThemeFamily, type ThemeSeeds,
} from '../theme-family.ts'
import { ThemeEditor } from './ThemeEditor.tsx'
import type { ThemeKey } from './locales.ts'
import css from './AppearanceSection.module.css'

const BUILTIN_FAMILY_NAME_KEYS: Partial<Record<string, ThemeKey>> = {
  midnight: 'family.midnight',
  celadon: 'family.celadon',
  violet: 'family.violet',
  amber: 'family.amber',
  paper: 'family.paper',
  contrast: 'family.contrast',
}

function formatThemeFamilyName(family: ThemeFamily, t: (key: ThemeKey) => string): string {
  if (family.origin !== 'builtin') return family.name
  const key = BUILTIN_FAMILY_NAME_KEYS[family.id]
  return key !== undefined ? t(key) : family.name
}

export interface ThemeLibraryProps {
  families: readonly ThemeFamily[]
  customThemes: readonly ThemeFamily[]
  activeLightThemeId: string
  activeDarkThemeId: string
  resolvedMode: 'light' | 'dark'
  t: (key: ThemeKey) => string
  setThemeHalf: (mode: 'light' | 'dark', id: string) => void
  setCustomThemes: (families: ThemeFamily[]) => void
  previewTheme: (family: ThemeFamily | null) => void
}

function sameOverrides(
  left: ThemeSeeds['overrides'],
  right: ThemeSeeds['overrides'],
): boolean {
  if (left === right) return true
  if (left === undefined || right === undefined) return false
  const leftKeys = Object.keys(left)
  const rightKeys = Object.keys(right)
  if (leftKeys.length !== rightKeys.length) return false
  for (const key of leftKeys) {
    if (left[key] !== right[key]) return false
  }
  return true
}

function sameSeeds(left: ThemeSeeds, right: ThemeSeeds): boolean {
  return left === right || (
    left.accent === right.accent
    && left.background === right.background
    && left.foreground === right.foreground
    && left.contrast === right.contrast
    && sameOverrides(left.overrides, right.overrides)
  )
}

function sameFamilies(left: readonly ThemeFamily[], right: readonly ThemeFamily[]): boolean {
  if (left === right) return true
  if (left.length !== right.length) return false
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i]!
    const b = right[i]!
    if (a === b) continue
    if (
      a.id !== b.id
      || a.name !== b.name
      || a.origin !== b.origin
      || a.skin !== b.skin
      || a.wallpaper !== b.wallpaper
      || !sameSeeds(a.light, b.light)
      || !sameSeeds(a.dark, b.dark)
    ) {
      return false
    }
  }
  return true
}

function areThemeLibraryPropsEqual(prev: ThemeLibraryProps, next: ThemeLibraryProps): boolean {
  return prev.activeLightThemeId === next.activeLightThemeId
    && prev.activeDarkThemeId === next.activeDarkThemeId
    && prev.resolvedMode === next.resolvedMode
    && prev.t === next.t
    && prev.setThemeHalf === next.setThemeHalf
    && prev.setCustomThemes === next.setCustomThemes
    && prev.previewTheme === next.previewTheme
    && sameFamilies(prev.families, next.families)
    && sameFamilies(prev.customThemes, next.customThemes)
}

/**
 * Render the theme library grid and editor.
 * @param props - families, selected halves, and write callbacks.
 * @returns the library tree.
 */
function ThemeLibraryImpl({
  families,
  customThemes,
  activeLightThemeId,
  activeDarkThemeId,
  resolvedMode,
  t,
  setThemeHalf,
  setCustomThemes,
  previewTheme,
}: ThemeLibraryProps) {
  const fileRef = useRef<HTMLInputElement>(null)
  const [draft, setDraft] = useState<ThemeFamily | null>(null)
  const [pendingDelete, setPendingDelete] = useState<ThemeFamily | null>(null)
  const [importError, setImportError] = useState<{ id: number; text: string } | null>(null)
  const importErrorId = useRef(0)
  const [copied, setCopied] = useState<{ id: number; text: string } | null>(null)
  const copiedId = useRef(0)

  // The preview layer belongs to the open editor; leaving the page (or
  // unmounting mid-edit) must restore the stored theme.
  useEffect(() => () => { previewTheme(null) }, [previewTheme])

  const openDraft = (family: ThemeFamily): void => {
    setDraft(family)
    previewTheme(family)
  }

  const updateDraft = (family: ThemeFamily): void => {
    setDraft(family)
    previewTheme(family)
  }

  const closeDraft = (): void => {
    setDraft(null)
    previewTheme(null)
  }

  const reserved = new Set([...getReservedThemeIds(), ...customThemes.map(family => family.id)])

  const startCreate = (): void => {
    const activeId = resolvedMode === 'light' ? activeLightThemeId : activeDarkThemeId
    const source = families.find(family => family.id === activeId)
      ?? families.find(family => family.id === activeLightThemeId || family.id === activeDarkThemeId)
      ?? families[0]!
    openDraft(duplicateThemeFamily({ ...source, name: formatThemeFamilyName(source, t) }, reserved))
  }

  const saveDraft = (next: ThemeFamily): void => {
    setCustomThemes(replaceCustomTheme(customThemes, next))
    setThemeHalf('light', next.id)
    setThemeHalf('dark', next.id)
    closeDraft()
  }

  const importFile = async (file: File): Promise<void> => {
    try {
      const raw = await file.text()
      const imported = normalizeImportedThemeFamily(parseThemeFamilyJson(raw), reserved)
      setCustomThemes(replaceCustomTheme(customThemes, imported))
      setImportError(null)
    } catch {
      importErrorId.current += 1
      setImportError({ id: importErrorId.current, text: t('library.importFailed') })
    }
  }

  const half = (family: ThemeFamily, mode: 'light' | 'dark') => {
    const active = (mode === 'light' ? activeLightThemeId : activeDarkThemeId) === family.id
    const seeds = family[mode]
    const tokens = family.id === DEFAULT_FAMILY_ID
      ? DEEPSEEK_SOLID_SURFACES[mode]
      : deriveThemePreview(seeds, mode)
    const frameBg = tokens['--dsh-chrome-topbar-bg'] ?? seeds.background
    const surfaceBg = tokens['--dsh-workspace-surface-bg'] ?? seeds.background
    const railBg = tokens['--dsh-sidebar-row-selected-bg'] ?? seeds.foreground
    const cardBorder = mode === 'dark' ? 'rgba(255, 255, 255, 0.10)' : 'rgba(15, 23, 42, 0.08)'
    return (
      <button
        type="button"
        className={clsx(css.half, active && css.halfActive)}
        style={{ background: frameBg, color: seeds.foreground }}
        aria-label={`${formatThemeFamilyName(family, t)} ${t(mode === 'light' ? 'editor.light' : 'editor.dark')}`}
        aria-pressed={active}
        onClick={() => { setThemeHalf(mode, family.id) }}
      >
        <span className={css.miniUi} aria-hidden="true">
          <span className={css.miniRail} style={{ background: railBg }} />
          <span className={css.miniCard} style={{
            backgroundColor: surfaceBg, borderColor: cardBorder, '--preview-accent': seeds.accent,
          } as CSSProperties}>
            <span className={css.miniLines} />
          </span>
        </span>
        <span className={css.halfLabel}>
          {t(mode === 'light' ? 'appearance.light' : 'appearance.dark')}
        </span>
      </button>
    )
  }

  return (
    <div className={css.library}>
      <div className={css.libraryHeader}>
        <h3 className={css.subtitle}>{t('library.title')}</h3>
        <div className={css.libraryActions}>
          <Button type="button" variant="outline" onClick={startCreate}>{t('library.create')}</Button>
          <Button type="button" variant="outline" onClick={() => { fileRef.current?.click() }}>
            {t('library.import')}
          </Button>
          <input
            ref={fileRef}
            type="file"
            accept="application/json,.json"
            hidden
            onChange={event => {
              const file = event.currentTarget.files?.[0]
              event.currentTarget.value = ''
              if (file) void importFile(file)
            }}
          />
        </div>
      </div>
      <div className={css.grid}>
        {families.map((family) => {
          const cardActive = (resolvedMode === 'light' ? activeLightThemeId : activeDarkThemeId) === family.id
          return (
            <article
              key={family.id}
              data-active={cardActive ? 'true' : undefined}
              className={clsx(css.card, cardActive && css.cardActive)}
            >
              <div className={css.preview}>
                {half(family, 'light')}
                {half(family, 'dark')}
              </div>
              <div className={css.cardFoot}>
                <p className={css.cardName}>{formatThemeFamilyName(family, t)}</p>
                <div className={css.cardFootRight}>
                  <div className={css.cardActions}>
                    <button
                      type="button"
                      className={css.iconButton}
                      aria-label={t('library.duplicate')}
                      title={t('library.duplicate')}
                      onClick={() => { openDraft(duplicateThemeFamily({ ...family, name: formatThemeFamilyName(family, t) }, reserved)) }}
                    >
                      <IconCopyOutline16 size={14} />
                    </button>
                    {family.origin === 'custom' ? (
                      <>
                        <button
                          type="button"
                          className={css.iconButton}
                          aria-label={t('library.edit')}
                          title={t('library.edit')}
                          onClick={() => { openDraft(family) }}
                        >
                          <IconEditOutline16 size={14} />
                        </button>
                        <button
                          type="button"
                          className={css.iconButton}
                          aria-label={t('library.export')}
                          title={t('library.export')}
                          onClick={() => {
                            void writeClipboard(serializeThemeFamily(family)).then((ok) => {
                              if (!ok) return
                              copiedId.current += 1
                              setCopied({ id: copiedId.current, text: t('library.copied') })
                            })
                          }}
                        >
                          <IconRightUpOutline14 />
                        </button>
                        <button
                          type="button"
                          className={css.iconButton}
                          aria-label={t('library.delete')}
                          title={t('library.delete')}
                          onClick={() => {
                            setPendingDelete(family)
                          }}
                        >
                          <IconTrashOutline16 size={14} />
                        </button>
                      </>
                    ) : null}
                  </div>
                  {cardActive ? <span className={css.activePill}>{t('library.inUse')}</span> : null}
                </div>
              </div>
            </article>
          )
        })}
      </div>
      {draft !== null ? (
        <ThemeEditor
          family={draft}
          resolvedMode={resolvedMode}
          t={t}
          onChange={updateDraft}
          onSave={() => { saveDraft(draft) }}
          onCancel={closeDraft}
        />
      ) : null}
      <Modal
        open={pendingDelete !== null}
        onClose={() => { setPendingDelete(null) }}
        title={t('library.deleteTitle')}
        tone="warning"
        closeLabel={t('library.close')}
        footer={(
          <>
            <Button type="button" variant="outline" onClick={() => { setPendingDelete(null) }}>
              {t('editor.cancel')}
            </Button>
            <Button
              type="button"
              variant="outline"
              className={css.dangerAction}
              onClick={() => {
                if (pendingDelete === null) return
                setCustomThemes(customThemes.filter(item => item.id !== pendingDelete.id))
                setPendingDelete(null)
              }}
            >
              {t('library.delete')}
            </Button>
          </>
        )}
      >
        <p className={css.hint}>
          {t('library.deleteBody').replace('{name}', pendingDelete?.name ?? '')}
        </p>
      </Modal>
      {importError !== null ? (
        <Toast
          key={importError.id}
          tone="error"
          text={importError.text}
          onDone={() => { setImportError(null) }}
        />
      ) : null}
      {copied !== null ? (
        <Toast
          key={`copied-${copied.id}`}
          tone="success"
          text={copied.text}
          onDone={() => { setCopied(null) }}
        />
      ) : null}
    </div>
  )
}

export const ThemeLibrary = memo(ThemeLibraryImpl, areThemeLibraryPropsEqual)
