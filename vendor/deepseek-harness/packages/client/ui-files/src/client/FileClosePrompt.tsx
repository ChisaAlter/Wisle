/** Existing unsaved-file confirmation rendered once above all Sidebar tabs. */
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace, PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { FileCloseRequest } from './desktop-file-state.ts'

/** Callbacks and private observable bound by the slot renderer. */
export interface FileClosePromptInjected {
  hooks: { closeRequest: ObservableSnapshot<FileCloseRequest | undefined> }
  cancelClose(): void
  discardClose(): void
  saveClose(): Promise<void>
}

/** Shared close prompt using the baseline Modal and Button primitives. */
export function FileClosePrompt({ useCloseRequest, cancelClose, discardClose, saveClose, t }:
  PropsLocale<'files'> & InjectFace<FileClosePromptInjected>) {
  const request = useCloseRequest(value => value)
  return <Modal
    open={request !== undefined}
    onClose={cancelClose}
    title={t('unsaved.title')}
    description={t(request?.conflict ? 'unsaved.conflict' : 'unsaved.body')}
    closeLabel={t('unsaved.close')}
    footer={<>
      <Button variant="ghost" disabled={request?.busy} onClick={cancelClose}>{t('unsaved.keep')}</Button>
      <Button variant="ghost" disabled={request?.busy} onClick={discardClose}>{t('unsaved.discard')}</Button>
      {!request?.conflict && <Button variant="primary" disabled={request?.busy} loading={request?.busy === true}
        feedback={request?.busy ? t('preview.saving') : undefined}
        onClick={() => { void saveClose() }}>{t('unsaved.save')}</Button>}
    </>}
  >
    <p>{request?.path}</p>
    {request?.failed && !request.conflict && <p role="alert">{t('error.write')}</p>}
  </Modal>
}
