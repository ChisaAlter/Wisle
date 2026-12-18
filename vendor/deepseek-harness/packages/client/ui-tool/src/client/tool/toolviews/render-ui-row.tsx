/** Present a streaming or completed generated interface through its Session-owned renderer. */
import { useCallback } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { PropsLocale, PropsRenderSlots } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { ToolCallViewProps } from '../../contract/slots.ts'
import { toolFileInject, type ToolFileInjected } from '../file-menu.ts'
import { GenericToolCard } from './GenericToolCard.tsx'
import { CONVERSATION_NS as NS } from '../../locale.ts'

type RenderUiProps = ToolCallViewProps & ToolFileInjected & PropsLocale<'conversation'> & PropsRenderSlots<'tool.call.whale-ui'>
function isWhaleMetadata(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || !('whaleUi' in value)) return false
  const payload = value.whaleUi
  if (typeof payload !== 'object' || payload === null || !('version' in payload) || payload.version !== 1) return false
  if ('mode' in payload && payload.mode === 'state-patch') {
    return 'targetId' in payload && typeof payload.targetId === 'string'
      && 'statePatch' in payload && typeof payload.statePatch === 'object'
      && payload.statePatch !== null && !Array.isArray(payload.statePatch)
  }
  return 'language' in payload && payload.language === 'whale-ui'
    && 'program' in payload && typeof payload.program === 'string'
}
/** Resolve a streaming Whale UI program or serialized JSON spec from PartialArguments. */
export function streamingRenderUiProgram(args: ToolCallViewProps['block']['args']): string | undefined {
  const language = args.complete('language') ? args.text('language') : undefined
  if (language !== undefined && language !== 'whale-ui') return undefined
  const program = args.text('program')
  if (program !== undefined && program.trim() !== '') return program
  const specText = args.text('spec')
  if (specText !== undefined && specText.trimStart().startsWith('{')) return specText
  const spec = args.value('spec')
  if (typeof spec === 'object' && spec !== null && !Array.isArray(spec) && Object.keys(spec).length > 0) {
    return JSON.stringify(spec)
  }
  return undefined
}

/** Present one streaming or settled render_ui tool call through the Whale UI slot. */
export function RenderUiRow(props: RenderUiProps) {
  const { getTriggerProps } = props.useContextMenu()
  const { sessionId, resolveFilePath } = props
  const getFileTriggerProps = useCallback((path: string) => getTriggerProps(() => ({
    kind: 'file', value: { sessionId, path: resolveFilePath(path) },
  })), [getTriggerProps, sessionId, resolveFilePath])
  if (props.phase === 'preparing' || props.phase === 'start') {
    const program = streamingRenderUiProgram(props.block.args)
    if (program !== undefined) {
      return props.renderSlot('tool.call.whale-ui', {
        callId: props.callId,
        streaming: true,
        metadata: { whaleUi: { version: 1, language: 'whale-ui', program } },
      })
    }
    return <GenericToolCard {...props} getFileTriggerProps={getFileTriggerProps} />
  }
  if (props.block.isError || !isWhaleMetadata(props.block.meta)) {
    return <GenericToolCard {...props} getFileTriggerProps={getFileTriggerProps} />
  }
  return props.renderSlot('tool.call.whale-ui', {
    callId: props.callId,
    seq: props.block.seq,
    streaming: false,
    metadata: props.block.meta,
  })
}

/** Register the tool card while retaining generic preparation and failed results. */
export const renderUiToolview = {
  name: 'whale-ui-toolview',
  inject: ['slots', 'sessions'],
  apply(ctx: Context): void {
    ctx.slots.inject('tool.call.toolview', () => ctx.slots.register({
      name: 'tool.call.toolview', key: 'render_ui', locale: NS,
      inject: toolFileInject(ctx),
      children: { 'tool.call.whale-ui': { kind: 'single', scope: 'session' } },
    }, RenderUiRow))
  },
}
