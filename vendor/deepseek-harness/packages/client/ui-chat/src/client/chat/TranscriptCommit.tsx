/** Commit boundary of the transcript rows, where the viewport keeps what the reader sees still. */
import { Component, type ReactNode } from 'react'
import type { ChatViewport } from './use-chat-viewport.ts'

interface TranscriptCommitProps {
  readonly viewport: ChatViewport
  readonly sessionId: string
  readonly active: boolean
  readonly children: ReactNode
}

/**
 * React offers a read of the outgoing DOM only to class components. The update hook runs after the rows' own
 * layout effects and before the containing view's, whose scroll policy then starts from a settled position.
 */
export class TranscriptCommit extends Component<TranscriptCommitProps> {
  private continues(previous: TranscriptCommitProps): boolean {
    return previous.active && this.props.active && previous.sessionId === this.props.sessionId
  }

  override getSnapshotBeforeUpdate(previous: TranscriptCommitProps): null {
    if (previous.active) this.props.viewport.willCommit(!this.continues(previous))
    return null
  }

  override componentDidUpdate(previous: TranscriptCommitProps): void {
    if (this.continues(previous)) this.props.viewport.didCommit()
  }

  override render(): ReactNode {
    return this.props.children
  }
}
