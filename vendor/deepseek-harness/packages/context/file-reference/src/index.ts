/**
 * File-reference discovery seam shared by host-backed user interfaces.
 *
 * @module @deepseek-ai/dsh-file-reference
 */

import { type Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'

import type { FileReferenceCandidate } from './types.ts'

export { activeAtToken, formatFileMention } from './grammar.ts'
export type { ActiveAtToken, FileReferenceCandidate } from './types.ts'

/** Model guidance for path-only references selected by a user interface. */
export const FILE_REFERENCE_PROMPT = 'Tokens prefixed with @ are paths the user explicitly referenced. Relative paths resolve from the workspace root; absolute paths identify files or directories on the host. A trailing slash marks a directory: list it when its contents matter. Anything else is a file: use the read tool when its contents are needed, and do not claim to have inspected it before reading. @"..." quotes a path containing spaces.'

declare module '@deepseek-ai/cordis' {
  interface Context {
    fileReferences: FileReferenceService
  }
}

/**
 * Host capability for cancellable file-reference discovery. The seam owns the
 * `fileReferences` Remote namespace, so every provider exports it.
 */
export abstract class FileReferenceService extends TypertRemoteService {
  constructor(ctx: Context) {
    super(ctx, 'fileReferences')
  }

  /**
   * List file and directory candidates for one agent's working directory.
   * @param agent - target agent whose session cwd bounds discovery.
   * @param query - path text following `@` or `@"`.
   * @param signal - caller cancellation.
   * @param workingDirectory - optional Host-selected user navigation root; never changes the Agent cwd.
   * @returns deterministic path-only candidates.
   */
  abstract list(
    agent: Agent,
    query: string,
    signal: AbortSignal,
    workingDirectory?: string,
  ): Promise<FileReferenceCandidate[]>

  /**
   * Remote face of {@link FileReferenceService.list}, exported as `fileReferences/list`.
   * @param agent - target agent resolved from the Session identity on the wire.
   * @param query - path text following `@` or `@"`.
   * @param signal - caller cancellation.
   * @returns deterministic path-only candidates from the active provider.
   */
  @Remote('list')
  remoteList(
    agent: Agent,
    query: string,
    signal: AbortSignal,
  ): Promise<FileReferenceCandidate[]> {
    const presentation = agent.session.snapshotEvents().findLast(event => event.type === 'session/presentation')
    const workingDirectory = presentation?.type === 'session/presentation'
      ? (presentation.data as { readonly workingDirectory?: string } | null | undefined)?.workingDirectory
      : undefined
    if (workingDirectory === undefined) return this.list(agent, query, signal)
    // Presentation is a navigation hint. Only a registered, user-selected Workspace may supply this root.
    const workspaceRegistry = this.ctx.get('workspaceRegistry') as { list(): readonly { readonly path: string }[] } | undefined
    if (!workspaceRegistry || !workspaceRegistry.list().some(workspace => workspace.path === workingDirectory)) {
      return Promise.resolve([])
    }
    return this.list(agent, query, signal, workingDirectory)
  }
}

export default FileReferenceService
