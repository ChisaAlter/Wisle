import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { loadGenui } from './genui-helpers.mjs'
const api = await loadGenui(`
 export * from './genui/shared/fence-resolve.ts'
 export * from './genui/shared/fence-repair.ts'
 export * from './genui/shared/fence-language.ts'
 export * from './genui/client/guard.ts'
 export * from './genui/client/walk-spec.ts'
 export * from './genui/client/safe-math.ts'
 export * from './genui/client/computed.ts'
 export * from './genui/client/genui-runtime/value-utils.ts'
 export * from './genui/client/i18n/runtime.ts'
 export * from './genui/client/mermaid-safe.ts'
 export * from './genui/client/artifact/create.ts'
 export * from './genui/client/artifact/portability.ts'
 export * from './genui/client/artifact/html.ts'
 export * from './genui/client/artifact/parse.ts'
 export * from './genui/client/artifact/download.ts'
 export * from './genui/client/artifact/types.ts'
 export * from './genui/client/genui-runtime/limits.ts'
 export * from './genui/client/source-fence.ts'
 export * from './genui/client/asset-loader.ts'
 export * from './genui/client/genui-runtime/support.ts'
 export * from './runtime/validate-genui.ts'
 export { HEAVY_STREAMING_TYPES, containsHeavyStreamingNode } from './runtime/genui-adapter.tsx'
 export { validateWhaleDocument } from './runtime/validate.ts'
 export { generateCompactWhaleGuide } from './runtime/guide.ts'
 export { isHostMessage, isStatePatch, isWhaleCapabilities, resolveWhaleCapabilities } from './viewer/protocol.ts'
`)

test('G6 completed whole-body repair retains the recoverable tail', () => {
  const raw = '{"items":[{"type":"text","content":"first"},{"type":"text","content":"second",}]}'
  const result = api.resolveFence(raw, { settled: true })
  assert.equal(result.status, 'complete')
  assert.equal(result.repaired, true)
  assert.deepEqual(result.spec.items.map(node => node.content), ['first', 'second'])
  const truncated = api.resolveFence('{"items":[{"type":"text","content":"first"},{"type":"text","content":"second', { settled: true })
  assert.equal(truncated.spec.items.length, 2)
  assert.equal(truncated.complete, true)
})
test('G6 displayed partial validation failures remain errors', () => {
  const result = api.resolveFence('{"items":[{"type":"text","content":"first"},{"type":"stat","label":"bad"}]}', { settled: true })
  assert.equal(result.status, 'partial')
  assert.equal(result.complete, false)
  assert.equal(result.spec.items.length, 1)
  assert(result.errors.some(error => error.includes('value')))
  assert(result.errors.some(error => error.includes('dropped')))
})
test('policy-truncated tabs and accordion retain previews but never report complete success', () => {
  for (const [type, cap] of [['tabs',12],['accordion',24]]) {
    const sections = Array.from({length:cap + 1}, (_, index) => ({label:`Tab ${index}`,title:`Section ${index}`,items:[{type:'text',content:`child ${index}`}]}))
    const spec = {items:[type === 'tabs' ? {type,tabs:sections} : {type,items:sections}]}
    const processed = api.processGenuiSpec(spec)
    assert(processed.errors.some(error => error.includes('component nodes were truncated by policy limits')))
    assert.equal(api.isRenderableProcess(processed),false)
    assert(processed.warnings.some(warning => warning.kind === 'truncated'))
    for (const settled of [true,false]) {
      const result = api.resolveFence(JSON.stringify(spec),{settled})
      assert.equal(result.complete,false)
      assert.equal(result.status,settled ? 'partial' : 'streaming-partial')
      assert(result.errors.some(error => error.includes('component nodes were truncated by policy limits')))
      assert.equal(result.spec.items[0][type === 'tabs' ? 'tabs' : 'items'].length,cap)
      assert.equal(api.countGenuiNodes(result.spec),cap + 1)
    }
  }
})
test('depth clipping is an explicit error even when the bounded node ledger cannot count the lost leaf', () => {
  let node = {type:'text',content:'too deep'}
  for (let depth = 0; depth < 9; depth++) node = {type:'col',items:[node]}
  const result = api.resolveFence(JSON.stringify({items:[node]}),{settled:true})
  assert.equal(result.complete,false)
  assert(result.errors.some(error => error.includes('exceeds max depth 8')))
  assert.equal(result.status,'partial')
})
test('unknown optional-field warnings do not invalidate complete renderable content', () => {
  const result = api.resolveFence('{"items":[{"type":"text","content":"visible","unused":"warning only"}]}',{settled:true})
  assert.equal(result.complete,true)
  assert.equal(result.status,'complete')
  assert.deepEqual(result.errors,[])
  assert(result.processed.warnings.some(warning => warning.kind === 'unknown-field'))
})

test('streaming incomplete input is never complete', () => {
  const result = api.resolveFence('{"items":[{"type":"text","content":"first"},{"type":"text","content":"sec', { settled: false })
  assert.equal(result.status, 'streaming-partial')
  assert.equal(result.complete, false)
  assert.equal(result.spec.items.length, 1)
})
test('G9 typed traversal preserves opaque records and export data', () => {
  const opaque = { type: 'image', src: 'data:image/png;base64,AA==', items: [{ type: 'input', inputType: 'password', value: 'keep data' }] }
  const spec = { items: [
    { type: 'file-tree', items: [{ type: 'dir', name: 'src', children: [{ type: 'file', name: 'main.ts' }] }] },
    { type: 'json', value: opaque },
    { type: 'accordion', items: [{ title: 'Secrets', items: [{ type: 'input', id: 'secret', inputType: 'password', value: 'strip' }] }] },
  ] }
  const paths = []
  api.walkGenuiNodes(spec, (node, path) => paths.push([node.type, path]))
  assert.deepEqual(paths.map(entry => entry[0]), ['file-tree', 'json', 'accordion', 'input'])
  assert.equal(api.countGenuiNodes(spec), 4)
  const artifact = api.createGenuiArtifact(spec, { fields: { secret: 'nope', safe: 'ok' }, componentState: { tab: 1 } }, { locale: 'en', theme: 'light' })
  assert.deepEqual(artifact.spec.items[1].value, opaque)
  assert.equal(artifact.spec.items[2].items[0].items[0].value, undefined)
  assert.deepEqual(artifact.state.fields, { safe: 'ok' })
  assert.deepEqual(api.analyzeGenuiPortability(artifact.spec).customTypes, [])
  const html = api.createStandaloneHtmlDocument(artifact, new Map([['standalone-runtime.js', new TextEncoder().encode('// runtime')]]), 'https://whale.invalid/')
  const encoded = /id="genui-artifact">([^<]+)/.exec(html)[1]
  const restored = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'))
  assert.deepEqual(restored.spec.items[1].value, opaque)
  assert.deepEqual(api.parseGenuiArtifact(artifact).state.componentState, { tab: 1 })
})
test('typed child repair and validation count list children against the shared node budget', () => {
  const nested = { items: [{ type: 'list', items: Array.from({length: 50}, (_, index) => ({type:'col',items:Array.from({length:5}, () => ({type:'text',content:`item ${index}`}))})) }] }
  const result = api.processGenuiSpec(nested)
  assert.equal(result.renderedTotalCount, 200)
  assert(result.errors.some(error => error.includes('exceeds 200')))
  assert.equal(api.countGenuiNodes(result.spec), 200)
  const raw = {items:[{type:'tabs',tabs:[{label:'Tab',items:[{type:'accordion',items:[{title:'Section',items:[{type:'text',text:'alias'}]}]}]}]}]}
  assert.deepEqual(api.processGenuiSpec(raw).errors, [])
  assert.equal(raw.items[0].tabs[0].items[0].items[0].items[0].content, undefined)
})

test('unsupported components never complete successfully, while valid siblings can render with errors', async () => {
  const spec = {items:[{type:'text',content:'valid sibling'},{type:'imaginary',payload:{type:'also-opaque',items:[{type:'text',content:'opaque'}]}}]}
  const processed = api.processGenuiSpec(spec)
  assert.equal(processed.unsupportedComponents.length,1)
  assert.equal(processed.unsupportedComponents[0].path,'items[1]')
  assert(processed.errors.some(error => error.includes("unsupported component type 'imaginary'")))
  assert.equal(api.isRenderableProcess(processed),false)
  const resolved = api.resolveFence(JSON.stringify(spec), {settled:true})
  assert.equal(resolved.complete,false)
  assert.equal(resolved.status,'partial')
  assert.deepEqual(resolved.spec.items.map(node=>node.type),['text'])
  assert(resolved.errors.some(error => error.includes('imaginary')))
  const only = api.resolveFence('{"items":[{"type":"imaginary"}]}',{settled:true})
  assert.equal(only.spec,null)
  assert.equal(only.status,'failed')
  const bare = api.processGenuiSpec({type:'imaginary'})
  assert.equal(bare.unsupportedComponents[0].path,'items[0]')
  for (const type of ['constructor','toString','__proto__']) {
    const result = api.processGenuiSpec({items:[{type}]})
    assert.equal(result.unsupportedComponents[0].type,type)
    assert(result.errors.some(error => error.includes('unsupported component type')))
  }
  const registered = new Set(['text','imaginary'])
  assert.deepEqual(api.diagnoseUnsupportedGenuiTypes(spec,registered),[])
  const opaque = {items:[{type:'json',value:{type:'imaginary'}},{type:'file-tree',items:[{type:'file',name:'imaginary'}]}]}
  assert.deepEqual(api.diagnoseUnsupportedGenuiTypes(opaque),[])
  const artifact = api.createGenuiArtifact(spec,undefined,{locale:'en',theme:'light'})
  assert.deepEqual(api.parseGenuiArtifact(artifact).spec.items[1],spec.items[1])
  await assert.rejects(api.buildStandaloneHtml(artifact), /custom components: imaginary/)
})

test('SafeMath own function lookup and signed right-associative exponents', () => {
  for (const expr of ['constructor(1)', 'toString(1)', '__defineGetter__(1)']) assert.equal(api.compileMathExpr(expr), null)
  assert.equal(api.compileMathExpr('2^-2')(0), .25)
  assert.equal(api.compileMathExpr('2^-2^2')(0), 1 / 16)
  assert.equal(api.compileMathExpr('2^3^2')(0), 512)
  assert.equal(api.compileMathExpr('-2^2')(0), -4)
  assert.equal(api.compileMathExpr('pow(2,-3)')(0), .125)
})
test('G8 host code-block mapping skips directly rendered math and nested fence examples', () => {
  const markdown = '```math\nx^2\n```\n```whale-ui>\n{"items":[]}\n```\n````markdown\n```whale-ui\nexample\n```\n````'
  assert.equal(api.sourceFencesOf(markdown).length, 3)
  assert.equal(api.sourceCodeBlocksOf(markdown).length, 2)
  assert.equal(api.sourceLanguageAt(markdown, 0), 'whale-ui')
  assert.equal(api.sourceLanguageAt(markdown, 1), 'markdown')
  assert.equal(api.isGenuiFenceLanguage('whale-ui>'), true)
  assert.equal(api.isGenuiFenceLanguage('dsh-ui'), false)
})
test('opaque-viewer artifact bridge awaits download failures and uses host bundle bytes', async () => {
  const artifact = api.createGenuiArtifact({items:[{type:'text',content:'export me'}]}, undefined, {locale:'en',theme:'light'})
  const calls = []
  api.setGenuiDownloadHandler(async (blob, filename) => { calls.push({text:await blob.text(), filename, type:blob.type}) })
  await api.downloadGenuiArtifactJson(artifact)
  assert.equal(calls.length,1)
  assert.equal(JSON.parse(calls[0].text).format, 'whale-ui')
  api.setGenuiBundleLoader(async name => { assert.equal(name,'standalone-runtime.js'); return new TextEncoder().encode('// trusted runtime bytes') })
  globalThis.document = {baseURI:'https://whale.invalid/'}
  try {
    await api.downloadGenuiArtifactHtml(artifact)
    assert.equal(calls.length,2)
    assert(calls[1].text.includes('data-genui-bundle="runtime"'))
  } finally { delete globalThis.document }
  api.setGenuiDownloadHandler(async () => { throw new Error('Host download refused') })
  await assert.rejects(api.downloadGenuiArtifactJson(artifact), /Host download refused/)
})

test('Mermaid comments do not hide explicit kinds or acquire a flowchart header', () => {
  const code = '%% leading comment\nsequenceDiagram\nAlice->>Bob: Hi'
  assert.equal(api.ensureFlowchartKind(code), code)
  const flow = '%% leading comment\nflowchart TD\nA[中文 标签] --> B'
  assert.match(api.repairMermaidSource(flow), /A\["中文 标签"\]/)
  assert.equal(api.ensureFlowchartKind(flow), flow)
})

test('sanitizeEChartOption rejects __proto__, constructor, and prototype keys', () => {
  const malicious = JSON.parse('{"__proto__":{"polluted":true},"constructor":{"bad":1},"prototype":{"bad":2},"series":[{"type":"bar","data":[1,2]}]}')
  const processed = api.processGenuiSpec({ items: [{ type: 'echart', option: malicious }] })
  assert.deepEqual(processed.errors, [])
  const opt = processed.spec.items[0].option
  assert.equal(Object.getPrototypeOf(opt), Object.prototype)
  assert.equal(opt.polluted, undefined)
  assert.equal(Object.hasOwn(opt, '__proto__'), false)
  assert.equal(Object.hasOwn(opt, 'constructor'), false)
  assert.equal(Object.hasOwn(opt, 'prototype'), false)
  assert.deepEqual(opt.series, [{ type: 'bar', data: [1, 2] }])
  const onlyProto = JSON.parse('{"__proto__":{"polluted":true}}')
  const dropped = api.processGenuiSpec({ items: [{ type: 'echart', option: onlyProto }] })
  assert.equal(dropped.spec.items.length, 0)
})

test('sanitizeEChartOption enforces richText renderMode on array tooltips and strips dangerous formatters', () => {
  const cleaned = api.sanitizeEChartOption({
    tooltip: [
      { trigger: 'axis', renderMode: 'html', formatter: '{b}: {c}' },
      { trigger: 'item', formatter: '<img src=x onerror=alert(1)>' },
    ],
    series: [{ type: 'bar', data: [1, 2] }],
  })
  assert.ok(cleaned !== null)
  assert.equal(Array.isArray(cleaned.tooltip), true)
  assert.equal(cleaned.tooltip[0].renderMode, 'richText')
  assert.equal(cleaned.tooltip[0].formatter, '{b}: {c}')
  assert.equal(cleaned.tooltip[1].renderMode, 'richText')
  assert.equal(cleaned.tooltip[1].formatter, undefined)
})

test('carousel consumes node budget once without double-repairing children', () => {
  const cards = Array.from({ length: 20 }, (_, i) => ({
    type: 'card',
    items: [
      { type: 'text', content: `title ${i}` },
      { type: 'text', content: `body ${i}` },
      { type: 'text', content: `foot ${i}` },
    ],
  }))
  // 1 carousel + 20 cards + 60 texts = 81 nodes, plus 100 trailing texts = 181 <= 200.
  const trailing = Array.from({ length: 100 }, (_, i) => ({ type: 'text', content: `tail ${i}` }))
  const processed = api.processGenuiSpec({ items: [{ type: 'carousel', items: cards }, ...trailing] })
  assert.deepEqual(processed.errors, [])
  assert.equal(processed.renderedTotalCount, 181)
  assert.equal(api.countGenuiNodes(processed.spec), 181)
})

test('partialRepairGenuiSpec preserves deferPanelReferences on retry for panel append specs', () => {
  const appendSpec = {
    panel: true,
    append: true,
    items: [
      { type: 'text', content: 'External total: {{baseTotal}}' },
      { type: 'submit', label: 'Send', action: 'send', groups: ['externalGroup'] },
      { type: 'stat', label: 'broken-missing-value' },
    ],
  }
  const resolved = api.resolveFence(JSON.stringify(appendSpec), { settled: true })
  assert.equal(resolved.status, 'partial')
  assert.ok(resolved.spec !== null)
  assert.deepEqual(resolved.spec.items.map(node => node.type), ['text', 'submit'])
})

test('SafeMath runtime variable binding and computed WeakMap caching evaluate without recompiling', () => {
  const program = api.compileMathExprProgram('a * 2 + b', { vars: { a: 0, b: 0 }, allowImplicitVariables: false })
  assert.ok(program !== null)
  assert.equal(program.evaluate(0, { a: 3, b: 4 }), 10)
  assert.equal(program.evaluate(0, { a: 5, b: -1 }), 9)
  assert.equal(Number.isNaN(program.evaluate(0, {})), true)

  const spec = {
    computed: [
      { id: 'sum', expr: 'x + y' },
      { id: 'badFmt', expr: 'sum * 2', format: { style: 'currency', currency: 'INVALID' } },
    ],
    items: [
      { type: 'input', id: 'x', value: '2' },
      { type: 'input', id: 'y', value: '3' },
      { type: 'text', content: '{{sum}} / {{badFmt}}' },
    ],
  }
  const first = api.evaluateComputed(spec, { x: '4', y: '6' })
  assert.equal(first.values.sum, 10)
  assert.equal(first.formatted.badFmt, '20')
  const second = api.evaluateComputed(spec, { x: '10', y: '5' })
  assert.equal(second.values.sum, 15)
  assert.equal(second.formatted.badFmt, '30')

  const invalid = api.evaluateComputed(spec, { x: 'abc', y: '5' })
  assert.equal(invalid.errors.sum, api.t('computed.invalidInput'))
  const resolvedSpec = api.resolveComputedSpec(spec, invalid)
  assert.equal(resolvedSpec.items[2].content, `${api.t('computed.invalidInput')} / ${api.t('computed.invalidInput')}`)
})

test('color sanitizer rejects CSS delimiter injection while allowing standard rgb/hsl/tokens', () => {
  for (const safe of ['#fff', '#1a2b3c4d', 'rgb(10, 20, 30)', 'rgba(10, 20, 30, 0.5)', 'rgb(10 20 30 / 50%)', 'hsl(120deg 50% 50% / 0.5)', 'var(--dsw-accent, #000)']) {
    assert.equal(api.color(safe), safe, safe)
  }
  for (const unsafe of ['rgb(1;background:red)', 'rgba(0,0,0,0);url(x)', 'hsl(0, 0%, 0%: bad)', 'rgb(var(--x))']) {
    assert.equal(api.color(unsafe), undefined, unsafe)
  }
})

test('describeJsonFailure reports location and GenuiBlock source has no raw NUL byte', () => {
  const err = api.describeJsonFailure('{"items": [}')
  assert.ok(typeof err === 'string' && err.length > 0)
  const source = readFileSync(new URL('../genui/client/GenuiBlock.tsx', import.meta.url))
  assert.equal(source.includes(0), false, 'GenuiBlock.tsx must not contain raw NUL bytes')
  assert.match(source.toString('utf8'), /`\$\{action\}\\0\$\{/)
})

test('compileGenuiDocument accepts only whale-ui JSON specs and strips panel flags', () => {
  const json = JSON.stringify({ panel: true, append: true, items: [{ type: 'text', content: 'hi' }] })
  const compiled = api.compileGenuiDocument(json, 'whale-ui')
  assert.deepEqual(compiled.errors, [])
  assert.match(compiled.program, /^root = Col\(\[Genui\(/)
  assert.equal(compiled.program.includes('"panel"'), false)
  assert.equal(compiled.program.includes('"append"'), false)
  const legacy = api.compileGenuiDocument(json, 'dsh-ui')
  assert.equal(legacy.program, json)
})

test('artifact format uses whale-ui defaults, rejects legacy dsh-genui, and formats filenames', async () => {
  assert.equal(api.GENUI_ARTIFACT_FORMAT, 'whale-ui')
  assert.equal(api.sanitizeArtifactFilename(undefined, '.whale-ui.json'), 'whale-ui.whale-ui.json')
  assert.equal(api.sanitizeArtifactFilename('   ', '.html'), 'whale-ui.html')
  assert.equal(api.sanitizeArtifactFilename('Sales: Q1/Q2', '.whale-ui.json'), 'Sales Q1Q2.whale-ui.json')

  const artifact = api.createGenuiArtifact({ items: [{ type: 'text', content: 'hello' }] }, undefined, { locale: 'en', theme: 'light' })
  assert.equal(artifact.format, 'whale-ui')
  assert.equal(api.parseGenuiArtifact({ ...artifact, format: 'dsh-genui' }), null)

  const downloads = []
  api.setGenuiDownloadHandler(async (blob, filename) => { downloads.push({ filename, text: await blob.text() }) })
  api.setGenuiBundleLoader(async () => new TextEncoder().encode('// rt'))
  await api.downloadGenuiArtifactJson(artifact)
  await api.downloadGenuiArtifactHtml(artifact)
  assert.equal(downloads[0].filename, 'whale-ui.whale-ui.json')
  assert.equal(downloads[1].filename, 'whale-ui.html')
})

test('standalone HTML keeps safe relative media under about:srcdoc and file: while rejecting unsafe protocols', async () => {
  const spec = {
    items: [
      { type: 'image', src: './photo.png', alt: 'Photo' },
      { type: 'video', src: 'https://cdn.example/clip.mp4', poster: './poster.jpg' },
      { type: 'image-group', items: [{ src: '/gallery/one.png', alt: 'One' }] },
    ],
  }
  const artifact = api.createGenuiArtifact(spec, undefined, { locale: 'en', theme: 'light' })
  const bundles = new Map([['standalone-runtime.js', new TextEncoder().encode('// rt')]])
  const extractSpec = html => {
    const encoded = /id="genui-artifact">([^<]+)/.exec(html)[1]
    return JSON.parse(Buffer.from(encoded, 'base64').toString('utf8')).spec
  }

  for (const baseURI of ['about:srcdoc', 'file:///C:/test.html']) {
    const restored = extractSpec(api.createStandaloneHtmlDocument(artifact, bundles, baseURI))
    assert.equal(restored.items[0].src, './photo.png')
    assert.equal(restored.items[1].src, 'https://cdn.example/clip.mp4')
    assert.equal(restored.items[1].poster, './poster.jpg')
    assert.equal(restored.items[2].items[0].src, '/gallery/one.png')
  }

  const httpRestored = extractSpec(api.createStandaloneHtmlDocument(artifact, bundles, 'https://whale.invalid/docs/view'))
  assert.equal(httpRestored.items[0].src, 'https://whale.invalid/docs/photo.png')
  assert.equal(httpRestored.items[1].poster, 'https://whale.invalid/docs/poster.jpg')
  assert.equal(httpRestored.items[2].items[0].src, 'https://whale.invalid/gallery/one.png')

  api.setGenuiBundleLoader(async () => new TextEncoder().encode('// srcdoc-rt'))
  globalThis.document = { baseURI: 'about:srcdoc' }
  try {
    const built = extractSpec(await api.buildStandaloneHtml(artifact))
    assert.equal(built.items[0].src, './photo.png')
    assert.equal(built.items[1].poster, './poster.jpg')
    assert.equal(built.items[2].items[0].src, '/gallery/one.png')
  } finally {
    delete globalThis.document
  }

  const unsafeArtifact = {
    ...artifact,
    spec: { items: [{ type: 'image', src: 'javascript:alert(1)', alt: 'Bad' }] },
  }
  assert.throws(
    () => api.createStandaloneHtmlDocument(unsafeArtifact, bundles, 'about:srcdoc'),
    error => error instanceof api.GenuiExportError && error.code === 'artifact-invalid',
  )
})

test('createStandaloneHtmlDocument enforces artifact validity and customTypes gates directly', () => {
  const bundles = new Map([['standalone-runtime.js', new TextEncoder().encode('// rt')]])
  assert.throws(
    () => api.createStandaloneHtmlDocument({ format: 'dsh-genui', version: 1, spec: { items: [] }, presentation: { locale: 'en', theme: 'light' } }, bundles),
    error => error instanceof api.GenuiExportError && error.code === 'artifact-invalid',
  )
  const customArtifact = api.createGenuiArtifact({ items: [{ type: 'text', content: 'ok' }, { type: 'custom-widget' }] }, undefined, { locale: 'en', theme: 'light' })
  assert.throws(
    () => api.createStandaloneHtmlDocument(customArtifact, bundles, 'about:srcdoc'),
    error => error instanceof api.GenuiExportError && error.code === 'unsupported-custom-component',
  )
})

test('image-group items cap matches between portability analysis and standalone HTML export', () => {
  const overCap = Array.from({ length: api.GENUI_LIMITS.maxImageGroupItems + 5 }, (_, index) => ({
    src: `https://cdn.example/img-${index}.png`,
    alt: `Img ${index}`,
  }))
  const overCapSpec = { items: [{ type: 'image-group', items: overCap }] }
  const report = api.analyzeGenuiPortability(overCapSpec)
  assert.equal(report.externalMedia.length, api.GENUI_LIMITS.maxImageGroupItems)
  assert.throws(
    () => api.createGenuiArtifact(overCapSpec, undefined, { locale: 'en', theme: 'light' }),
    error => error instanceof api.GenuiExportError && error.code === 'artifact-invalid',
  )

  const atCapSpec = { items: [{ type: 'image-group', items: overCap.slice(0, api.GENUI_LIMITS.maxImageGroupItems) }] }
  const artifact = api.createGenuiArtifact(atCapSpec, undefined, { locale: 'en', theme: 'light' })
  const html = api.createStandaloneHtmlDocument(artifact, new Map([['standalone-runtime.js', new TextEncoder().encode('// rt')]]), 'https://whale.invalid/')
  const encoded = /id="genui-artifact">([^<]+)/.exec(html)[1]
  const restored = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'))
  assert.equal(restored.spec.items[0].items.length, api.GENUI_LIMITS.maxImageGroupItems)
})

test('switching setGenuiBundleLoader invalidates cached runtime bundle bytes in buildStandaloneHtml', async () => {
  const artifact = api.createGenuiArtifact({ items: [{ type: 'text', content: 'cache-test' }] }, undefined, { locale: 'en', theme: 'light' })
  const decodeRuntime = html => {
    const encoded = /data-genui-bundle="runtime">([^<]+)/.exec(html)[1]
    return Buffer.from(encoded, 'base64').toString('utf8')
  }
  api.setGenuiBundleLoader(async () => new TextEncoder().encode('// bundle-v1'))
  const firstHtml = await api.buildStandaloneHtml(artifact)
  assert.equal(decodeRuntime(firstHtml), '// bundle-v1')

  api.setGenuiBundleLoader(async () => new TextEncoder().encode('// bundle-v2'))
  const secondHtml = await api.buildStandaloneHtml(artifact)
  assert.equal(decodeRuntime(secondHtml), '// bundle-v2')
})

test('containsHeavyStreamingNode detects direct and nested heavy visualization nodes', () => {
  assert.deepEqual([...api.HEAVY_STREAMING_TYPES].sort(), ['diagram', 'echart', 'map', 'mermaid', 'plot', 'scene3d'])
  assert.equal(api.containsHeavyStreamingNode({ items: [{ type: 'text', content: 'light' }] }), false)
  assert.equal(api.containsHeavyStreamingNode({ items: [{ type: 'echart', chart: 'bar', data: [] }] }), true)
  assert.equal(
    api.containsHeavyStreamingNode({
      items: [{ type: 'tabs', tabs: [{ label: 'T1', items: [{ type: 'col', items: [{ type: 'mermaid', code: 'graph TD; A-->B' }] }] }] }],
    }),
    true,
  )
})

test('validateWhaleDocument attaches at most 3 deduplicated Hint lines and compact guide stays single-source <= 1500 chars', () => {
  const mermaidRes = api.validateWhaleDocument('root = Col([Mermaid({})])', 'whale-ui')
  assert.equal(mermaidRes.complete, false)
  const mermaidHints = mermaidRes.errors.filter(line => line.startsWith('Hint: '))
  assert.ok(mermaidHints.length >= 1 && mermaidHints.length <= 3)
  assert.ok(mermaidHints.some(line => line.includes('Mermaid(') && line.includes('code:string')))

  const typoRes = api.validateWhaleDocument('root = Col([Buttton("x"), Cardd([]), Tabbles([])])', 'whale-ui')
  assert.equal(typoRes.complete, false)
  const typoHints = typoRes.errors.filter(line => line.startsWith('Hint: '))
  assert.ok(typoHints.length >= 1 && typoHints.length <= 3)
  assert.equal(new Set(typoHints).size, typoHints.length)
  assert.ok(typoHints.some(line => line.includes('Button(')))

  const compact = api.generateCompactWhaleGuide()
  assert.ok(compact.length <= 1500)
  assert.equal(compact.toLowerCase().includes('openui'), false)
  assert.match(compact, /statePatch/)
  for (const cat of ['Layout', 'Text', 'Inputs', 'Media and data', 'Play', 'Drawing', 'Other']) {
    assert.ok(compact.includes(cat), `missing category ${cat}`)
  }
})

test('protocol validators strictly enforce context, capabilities, and state-patch contracts', () => {
  const base = { channel: 'whale-ui', version: 2, instanceId: 'id-1' }
  assert.equal(api.isHostMessage({ ...base, type: 'context', locale: 'zh' }, 'id-1'), true)
  assert.equal(api.isHostMessage({ ...base, type: 'context' }, 'id-1'), false)
  assert.equal(api.isHostMessage({ ...base, type: 'context', capabilities: { actions: ['clipboard'], offline: true } }, 'id-1'), true)
  assert.equal(api.isHostMessage({ ...base, type: 'context', capabilities: { actions: ['assistant', 'open-file'] } }, 'id-1'), true)
  assert.equal(api.isHostMessage({ ...base, type: 'context', capabilities: { actions: ['bogus'] } }, 'id-1'), false)
  assert.equal(api.isHostMessage({ ...base, type: 'state-patch', patch: { $x: 1 } }, 'id-1'), true)
  assert.equal(api.isHostMessage({ ...base, type: 'state-patch', patch: { x: 1 } }, 'id-1'), false)
  assert.equal(api.isHostMessage({ ...base, type: 'state-patch', patch: {} }, 'id-1'), false)
  const overCap = Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`$k${i}`, i]))
  assert.equal(api.isHostMessage({ ...base, type: 'state-patch', patch: overCap }, 'id-1'), false)
  assert.deepEqual(api.resolveWhaleCapabilities(undefined).actions, ['assistant', 'open-url', 'clipboard', 'download'])
  assert.equal(api.resolveWhaleCapabilities(undefined).actions.includes('open-file'), false)
  assert.deepEqual(api.resolveWhaleCapabilities({ actions: ['assistant', 'open-file'] }).actions, ['assistant', 'open-file'])
})
