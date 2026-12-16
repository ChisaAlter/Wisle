import { defineTool } from '@deepseek-ai/dsh-tools'
import { existsSync, lstatSync, mkdirSync, realpathSync, statSync } from 'node:fs'
import path from 'node:path'
import {
  assertSafeMirrorReadSource,
  assertSafeMirrorWriteTarget,
  mkdirRemoteDirs,
  normalizeRemotePath,
  remoteDirname,
  resolveMirrorDownloadPath,
  resolveMirrorLocalPath,
} from './paths.js'
import { confirmFailureMessage, confirmModelAction as desktopConfirmModelAction } from './desktop-confirm.js'

const MIRROR_FS = { lstatSync, realpathSync, mkdirSync }

function resolveWorkspaceMirrorBase(binding, mirrorDirFor) {
  if (binding.mirrorDir) return binding.mirrorDir
  if (binding.ws) return mirrorDirFor(binding.ws, binding.host, binding.username, binding.port)
  return ''
}

export function createTransferTools({
  okOut,
  requireMachine,
  mirrorDirFor,
  config,
  audit,
  confirmModelActionOverride,
}) {
  const confirmModelAction = typeof confirmModelActionOverride === 'function'
    ? confirmModelActionOverride
    : desktopConfirmModelAction

  return [
    defineTool({
      name: 'rw_download',
      description:
        'Download a single remote file over SFTP into the local mirror of the current workspace (or a subpath inside that workspace mirror). Use when you need the actual file content locally, not just its text. Streams to disk (fastGet).',
      parameters: {
        path: { type: 'string', required: true, description: 'Absolute remote file path' },
        localPath: { type: 'string', description: 'Optional local destination inside the workspace mirror (relative to mirror root or absolute inside mirror; default preserves remote relative path)' },
      },
      output: okOut,
      async execute(args, exec) {
        const b = requireMachine(exec, 'rw_download')
        const p = normalizeRemotePath(String(args.path || ''))
        if (!p || p === '/') throw new Error('rw_download: a remote file path is required')
        const base = resolveWorkspaceMirrorBase(b, mirrorDirFor)
        if (!base) {
          throw new Error('rw_download: no remote workspace mirror set — run rw_pick_workspace first')
        }
        const candidate = args.localPath
          ? resolveMirrorLocalPath(path, base, String(args.localPath))
          : resolveMirrorDownloadPath(path, base, b.ws || '/', p)
        if (!candidate) {
          throw new Error('rw_download: resolved local path escapes mirror directory or targets .git')
        }
        const sftp = await b.pool.sftp()
        const st = await sftp.stat(p).catch(() => null)
        if (config.maxFileBytes > 0 && st && st.size > config.maxFileBytes) {
          throw new Error(`rw_download: file is ${st.size} bytes (over ${config.maxFileBytes} cap)`)
        }
        const local = assertSafeMirrorWriteTarget(MIRROR_FS, path, base, candidate, 'rw_download')
        await sftp.fastGet(p, local)
        const bytes = existsSync(local) ? statSync(local).size : 0
        return { ok: true, bytes, text: `downloaded ${bytes} bytes from ${p} → ${local}` }
      },
    }),

    defineTool({
      name: 'rw_upload',
      description:
        'Upload a local file from the current workspace mirror over SFTP to a path on the remote host (creating parent directories if needed). Use to push a single mirrored file directly, without a full rw_push of the whole mirror.',
      parameters: {
        localPath: { type: 'string', required: true, description: 'Local file path inside the current workspace mirror (relative to mirror root or absolute inside mirror)' },
        path: { type: 'string', required: true, description: 'Absolute remote destination path' },
      },
      output: okOut,
      async execute(args, exec) {
        const b = requireMachine(exec, 'rw_upload')
        const rp = normalizeRemotePath(String(args.path || ''))
        const lp = String(args.localPath || '')
        if (!rp || rp === '/' || !lp) throw new Error('rw_upload: both localPath and a remote path are required')
        const base = resolveWorkspaceMirrorBase(b, mirrorDirFor)
        if (!base) {
          throw new Error('rw_upload: no remote workspace mirror set — run rw_pick_workspace first')
        }
        const { local, stat: st } = assertSafeMirrorReadSource(MIRROR_FS, path, base, lp, 'rw_upload')
        if (config.maxFileBytes > 0 && st.size > config.maxFileBytes) {
          throw new Error(`rw_upload: file is ${st.size} bytes (over ${config.maxFileBytes} cap)`)
        }
        const confirmation = await confirmModelAction({
          tool: 'rw_upload',
          action: 'upload',
          effect: 'external',
          summary: `上传本地镜像文件到远端主机 ${b.username ? `${b.username}@` : ''}${b.host || 'remote'}`,
          details: `本地路径：${local}\n远端路径：${rp}\n文件大小：${st.size} 字节`,
        })
        if (!confirmation?.ok) {
          throw new Error(confirmFailureMessage(confirmation))
        }
        const sftp = await b.pool.sftp()
        await mkdirRemoteDirs(sftp, remoteDirname(rp))
        await sftp.fastPut(local, rp)
        audit('upload', `upload ${local} → ${rp}`, 0, b)
        return { ok: true, bytes: st.size, text: `uploaded ${st.size} bytes from ${local} → ${rp}` }
      },
    }),
  ]
}
