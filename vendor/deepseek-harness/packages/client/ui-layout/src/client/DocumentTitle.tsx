/**
 * Browser-tab / window title synchronization: pure effect, renders nothing.
 * Subscribes to the selected main panel and durable Session summary so title
 * edits stay off AppFrame's render path.
 */
import { useEffect } from 'react'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'

type DocumentTitleProps =
  Pick<PropsRuntime<'root'>, 'useSessions' | 'usePanelInfo'>
  & { readonly productTitle: string }

/**
 * Keep `document.title` aligned with the active durable Session title when the
 * conversation panel is shown, falling back to the product title otherwise.
 */
export function DocumentTitle({ productTitle, useSessions, usePanelInfo }: DocumentTitleProps) {
  const activePanelId = usePanelInfo(info => info.activePanelId)
  const sessionTitle = useSessions((state) => {
    for (const id of state.ids) {
      const candidate = state.byId[id]
      if (candidate !== undefined && (candidate.retainedBy.mainView ?? 0) > 0) {
        return candidate.title?.trim() || undefined
      }
    }
    return undefined
  })

  useEffect(() => {
    document.title = activePanelId === null && sessionTitle !== undefined
      ? `${sessionTitle} — ${productTitle}`
      : productTitle
    return () => { document.title = productTitle }
  }, [activePanelId, productTitle, sessionTitle])

  return null
}
