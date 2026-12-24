import { loadGenuiBundle } from '../asset-loader.ts'
import { GENUI_LIMITS } from '../genui-runtime/limits.ts'
import { safeMediaSrc } from '../genui-runtime/value-utils.ts'
import { walkGenuiNodes } from '../walk-spec.ts'
import { parseGenuiArtifact } from './parse.ts'
import { analyzeGenuiPortability } from './portability.ts'
import { GenuiExportError, type GenuiArtifactV1, type GenuiPortabilityReport, type GenuiStandaloneAsset } from './types.ts'
import { STANDALONE_THEME_CSS } from './standalone-theme.ts'
import type { GenuiSpec } from '../spec.ts'

/** 将二进制内容编码为不会闭合 script 标签的 Base64。 */
function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunkSize = 0x8000
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, Math.min(offset + chunkSize, bytes.length)))
  }
  return btoa(binary)
}

/** 转义 HTML 属性和标题中的文本。 */
function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]!)
}

/** 获取构建产物字节，失败时保留可识别的导出错误（缓存与失活由 asset-loader 统一管理）。 */
function fetchBundle(name: string, code: GenuiStandaloneAsset | 'runtime'): Promise<Uint8Array> {
  return loadGenuiBundle(name).catch(error => {
    if (error instanceof GenuiExportError) throw error
    throw new GenuiExportError(code === 'runtime' ? 'runtime-fetch-failed' : 'asset-fetch-failed', `${name}: ${error instanceof Error ? error.message : 'fetch failed'}`)
  })
}

/** 创建仅存放 Base64 数据的非执行 payload 节点。 */
function bundleElement(name: string, bytes: Uint8Array): string {
  return `<script type="application/octet-stream" data-genui-bundle="${name}">${bytesToBase64(bytes)}</script>`
}

/** 仅在 HTTP(S) 宿主下解析相对媒体路径；about:srcdoc / file: 等沙箱保留已验证的相对路径。 */
function httpBaseUrl(baseURI: string | undefined): URL | null {
  if (typeof baseURI !== 'string' || baseURI === '') return null
  try {
    const parsed = new URL(baseURI)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed : null
  } catch {
    return null
  }
}

/** 将媒体相对地址转换为导出页面所在 HTTP(S) 站点的绝对地址；非 HTTP(S) 沙箱保留安全相对地址。 */
function resolveMediaUrls(spec: GenuiSpec, baseURI?: string): GenuiSpec {
  const copy = structuredClone(spec)
  const base = httpBaseUrl(baseURI)
  const resolveUrl = (media: string): string => {
    const safe = safeMediaSrc(media)
    if (safe === undefined) throw new GenuiExportError('artifact-invalid', `media URL cannot be exported: ${media}`)
    if (/^https?:\/\//i.test(safe)) return safe
    if (base === null) return safe
    const url = new URL(safe, base)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new GenuiExportError('artifact-invalid', `media URL cannot be exported: ${media}`)
    return url.href
  }
  walkGenuiNodes(copy, value => {
    const node = value as unknown as Record<string, unknown>
    if (value.type === 'image-group') {
      // Gallery records have no node type. Only visit actual UI components,
      // never similarly shaped raw JSON/chart data embedded in another component.
      if (Array.isArray(node.items)) {
        const items = node.items.slice(0, GENUI_LIMITS.maxImageGroupItems)
        for (const item of items) {
          if (item === null || typeof item !== 'object') continue
          const image = item as Record<string, unknown>
          if (typeof image.src === 'string') image.src = resolveUrl(image.src)
        }
        node.items = items
      }
      return
    }
    if (value.type !== 'image' && value.type !== 'audio' && value.type !== 'video') return
    for (const field of value.type === 'video' ? ['src', 'poster'] : ['src']) {
      const media = node[field]
      if (typeof media === 'string') node[field] = resolveUrl(media)
    }
  })
  return copy
}

/** 返回执行内嵌 bundle 的静态启动代码。 */
function bootstrapSource(): string {
  return `
async function loadBundle(element) {
  const binary = atob(element.textContent.trim());
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  const url = URL.createObjectURL(new Blob([bytes], { type: 'text/javascript' }));
  try {
    await new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = url;
      script.onload = resolve;
      script.onerror = reject;
      document.head.appendChild(script);
    });
  } finally {
    URL.revokeObjectURL(url);
  }
}
async function start() {
  for (const element of document.querySelectorAll('[data-genui-bundle]')) await loadBundle(element);
  const encoded = document.querySelector('#genui-artifact').textContent.trim();
  const artifact = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(encoded), character => character.charCodeAt(0))));
  window.__GenuiStandalone__.mount(document.querySelector('#genui-root'), artifact);
}
start().catch(error => {
  const root = document.querySelector('#genui-root');
  root.textContent = error instanceof Error ? error.message : (document.documentElement.lang.startsWith('zh') ? '交互视图启动失败，请刷新页面重试。' : 'Interactive view couldn’t start. Refresh the page and try again.');
  root.setAttribute('role', 'alert');
});
`
}

/** 基于已校验的 artifact 与便携性报告组装完整的独立 HTML 文档。 */
function assembleStandaloneHtml(
  artifact: GenuiArtifactV1,
  report: GenuiPortabilityReport,
  bundles: ReadonlyMap<string, Uint8Array>,
  baseURI?: string,
): string {
  const htmlArtifact = { ...artifact, spec: resolveMediaUrls(artifact.spec, baseURI) }
  const encodedArtifact = bytesToBase64(new TextEncoder().encode(JSON.stringify(htmlArtifact)))
  const engines = report.requiredAssets.map(name => {
    const bytes = bundles.get(`${name}.js`)
    if (bytes === undefined) throw new GenuiExportError('asset-fetch-failed', `${name}.js: bundle unavailable`)
    return bundleElement(name, bytes)
  }).join('\n')
  const runtime = bundles.get('standalone-runtime.js')
  if (runtime === undefined) throw new GenuiExportError('runtime-fetch-failed', 'standalone-runtime.js: bundle unavailable')
  const csp = "default-src 'none'; script-src 'unsafe-inline' blob:; style-src 'unsafe-inline'; font-src data:; img-src 'self' data: blob: https: http:; media-src 'self' data: blob: https: http:; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'"
  return `<!doctype html>
<html lang="${artifact.presentation.locale === 'zh' ? 'zh-CN' : 'en'}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>${escapeHtml(artifact.spec.title ?? (artifact.presentation.locale === 'zh' ? '交互视图' : 'Interactive view'))}</title>
  <meta http-equiv="Content-Security-Policy" content="${csp}">
  <style>${STANDALONE_THEME_CSS}</style>
</head>
<body${artifact.presentation.theme === 'dark' ? ' data-ds-dark-theme' : ''}>
  <main id="genui-root"></main>
  <script type="application/octet-stream" id="genui-artifact">${encodedArtifact}</script>
  ${engines}
  ${bundleElement('runtime', runtime)}
  <script>${bootstrapSource()}</script>
</body>
</html>`
}

/** 校验 artifact 并使用已下载的运行文件生成完整的独立 HTML 文档。 */
export function createStandaloneHtmlDocument(
  rawArtifact: GenuiArtifactV1,
  bundles: ReadonlyMap<string, Uint8Array>,
  baseURI = typeof document !== 'undefined' ? document.baseURI : undefined,
): string {
  const artifact = parseGenuiArtifact(rawArtifact)
  if (artifact === null) throw new GenuiExportError('artifact-invalid', 'invalid GenUI artifact')
  const report = analyzeGenuiPortability(artifact.spec)
  if (report.customTypes.length > 0) {
    throw new GenuiExportError('unsupported-custom-component', `custom components: ${report.customTypes.join(', ')}`)
  }
  return assembleStandaloneHtml(artifact, report, bundles, baseURI)
}

/** 获取独立运行文件及规格实际使用的图形引擎，生成单文件 HTML。 */
export async function buildStandaloneHtml(rawArtifact: GenuiArtifactV1): Promise<string> {
  const artifact = parseGenuiArtifact(rawArtifact)
  if (artifact === null) throw new GenuiExportError('artifact-invalid', 'invalid GenUI artifact')
  const report = analyzeGenuiPortability(artifact.spec)
  if (report.customTypes.length > 0) {
    throw new GenuiExportError('unsupported-custom-component', `custom components: ${report.customTypes.join(', ')}`)
  }
  const names = [...report.requiredAssets.map(name => `${name}.js`), 'standalone-runtime.js']
  const results = await Promise.all(names.map(async name => [name, await fetchBundle(name, name === 'standalone-runtime.js' ? 'runtime' : name.slice(0, -3) as GenuiStandaloneAsset)] as const))
  return assembleStandaloneHtml(artifact, report, new Map(results), typeof document !== 'undefined' ? document.baseURI : undefined)
}
