/** Conversation Settings row for built-in next-prompt suggestions and optional dedicated model. */
import { useEffect, useId, useMemo, useState, type ChangeEvent } from 'react'
import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { InfoTip, SettingsSelect, Switch } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { NextPromptModelRoute } from '../../submission-settings.ts'
import css from './BeamRow.module.css'

/** One selectable non-ACP model route for next-prompt generation. */
export interface NextPromptModelOption {
  readonly provider: string
  readonly providerName: string
  readonly model: string
  readonly modelName: string
  readonly contextManagement?: string
}

/** Registration-side preference face. */
export interface NextPromptRowInjected {
  hooks: {
    /** Persisted next-prompt preference bound as useNextPrompt. */
    nextPrompt: SnapshotStore<boolean>
    /** Persisted dedicated next-prompt model route bound as useNextPromptModel (null = follow session model). */
    nextPromptModel: SnapshotStore<NextPromptModelRoute | null>
    /** Host writability bound as useWritable. */
    writable: SnapshotStore<boolean>
  }
  /** Enable or disable next-prompt suggestions. */
  setNextPrompt: (value: boolean) => void
  /** Choose a dedicated model route, or null to follow the current session's model. */
  setNextPromptModel: (value: NextPromptModelRoute | null) => void
  /** Load currently available non-ACP models from the Host catalog. */
  loadNextPromptModels?: (() => Promise<readonly NextPromptModelOption[]>) | undefined
}

/** Full Settings-row props. */
export type NextPromptRowProps =
  PropsRuntime<'settings.conversation.item'>
  & PropsLocale<'conversation'>
  & InjectFace<NextPromptRowInjected>

/** Encode a provider/model route as a stable option id ('\n' cannot appear in either id). */
function routeValue(provider: string, model: string): string {
  return `${provider}\n${model}`
}

/**
 * Render the next-prompt Switch and, when enabled, a restrained dedicated-model selector.
 * @param props - composed Settings slot props.
 * @returns the preference row.
 */
/* jscpd:ignore-start */
export function NextPromptRow({
  useNextPrompt, useNextPromptModel, useWritable,
  setNextPrompt, setNextPromptModel, loadNextPromptModels, t,
}: NextPromptRowProps) {
  const enabled = useNextPrompt(value => value)
  const selectedModel = useNextPromptModel(value => value)
  const writable = useWritable(value => value)
  const [catalogOptions, setCatalogOptions] = useState<readonly NextPromptModelOption[]>([])
  const [catalogLoaded, setCatalogLoaded] = useState(false)
  const titleId = useId()
  const modelTitleId = useId()

  useEffect(() => {
    if (!enabled || loadNextPromptModels === undefined) return
    let cancelled = false
    void loadNextPromptModels()
      .then((loaded) => {
        if (cancelled) return
        setCatalogOptions(loaded.filter(
          option => option.contextManagement !== 'provider' && !option.provider.startsWith('acp:'),
        ))
        setCatalogLoaded(true)
      })
      .catch(() => {
        if (!cancelled) setCatalogLoaded(true)
      })
    return () => { cancelled = true }
  }, [enabled, loadNextPromptModels])

  const currentValue = selectedModel === null ? '' : routeValue(selectedModel.provider, selectedModel.model)

  const selectOptions = useMemo(() => {
    const items: { id: string; label: string }[] = [
      { id: '', label: t('settings.nextPrompt.model.followSession') },
    ]
    if (selectedModel !== null
      && !catalogOptions.some(option => option.provider === selectedModel.provider && option.model === selectedModel.model)) {
      const route = `${selectedModel.provider} / ${selectedModel.model}`
      items.push({
        id: routeValue(selectedModel.provider, selectedModel.model),
        label: catalogLoaded ? t('settings.nextPrompt.model.unavailable', { route }) : route,
      })
    }
    for (const option of catalogOptions) {
      items.push({
        id: routeValue(option.provider, option.model),
        label: `${option.providerName} / ${option.modelName}`,
      })
    }
    return items
  }, [catalogLoaded, catalogOptions, selectedModel, t])

  return (
    <div
      className={css.row}
      style={{ flexDirection: 'column', alignItems: 'stretch', gap: 0 }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <div className={css.rowText}>
          <div className={css.titleRow}>
            <div className={css.title} id={titleId}>{t('settings.nextPrompt.label')}</div>
            <InfoTip content={t('settings.nextPrompt.hint')} subject={t('settings.nextPrompt.label')} />
          </div>
        </div>
        <Switch
          checked={enabled}
          disabled={!writable}
          aria-labelledby={titleId}
          onChange={(event: ChangeEvent<HTMLInputElement>) => {
            setNextPrompt(event.target.checked)
          }}
        />
      </div>
      {enabled && (
        <div className={css.modelRow}>
          <div className={css.rowText}>
            <div className={css.titleRow}>
              <div className={css.title} id={modelTitleId} style={{ fontSize: 13 }}>
                {t('settings.nextPrompt.model.label')}
              </div>
              <InfoTip content={t('settings.nextPrompt.model.hint')} subject={t('settings.nextPrompt.model.label')} />
            </div>
          </div>
          <div className={css.modelSelect}>
            <SettingsSelect
              variant="inline"
              size="sm"
              align="end"
              aria-labelledby={modelTitleId}
              value={currentValue}
              disabled={!writable}
              options={selectOptions}
              onChange={(id) => {
                if (id === '') {
                  setNextPromptModel(null)
                  return
                }
                const [provider = '', model = ''] = id.split('\n')
                if (provider !== '' && model !== '') {
                  setNextPromptModel({ provider, model })
                }
              }}
            />
          </div>
        </div>
      )}
    </div>
  )
}
/* jscpd:ignore-end */
