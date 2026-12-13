import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { loadGenui, installDom, changeInput, React } from './genui-helpers.mjs'
const env = installDom()
const requireLocal = createRequire(new URL('../package.json', import.meta.url))
const { createRoot } = requireLocal('react-dom/client')
const { act } = React
const api = await loadGenui(`
 export { GenuiBlock } from './genui/client/GenuiBlock.tsx'
 export { EChartNode, presetOption, themeStyleOption } from './genui/client/EChartNode.tsx'
 export { MapNode } from './genui/client/blocks/map.tsx'
 export { setGenuiMapConfig } from './genui/client/map-config.ts'
 export { Scene3DNode } from './genui/client/blocks/advanced.tsx'
 export { setGenuiAssetLoader } from './genui/client/asset-loader.ts'
 export { setLocale } from './genui/client/i18n/runtime.ts'
 export { processGenuiSpec } from './genui/client/guard.ts'
`)
api.setLocale('en')
let root
const h = React.createElement
async function render(element) { if (!root) root = createRoot(env.container); await act(async () => root.render(element)) }
async function click(element) { await act(async () => element.click()) }
async function unmount() { if (root) { await act(async () => root.unmount()); root = undefined } }
test.afterEach(unmount)
test.after(() => env.restore())

test('G3 tabs isolate same-position controls and restore edited values', async () => {
  let snapshot
  const spec = { items: [{ type: 'tabs', tabs: [
    { label: 'A', items: [{ type: 'input', id: 'a', label: 'Field A', value: 'Alpha' }] },
    { label: 'B', items: [{ type: 'input', id: 'b', label: 'Field B', value: 'Beta' }] },
  ] }] }
  await render(h(api.GenuiBlock, { spec, stateKey: 'doc:tabs', onStateChange: state => { snapshot = state } }))
  assert.equal(env.container.querySelector('input').value, 'Alpha')
  await act(async () => changeInput(env.container.querySelector('input'), 'Edited Alpha'))
  assert.equal(env.container.querySelector('input').value, 'Edited Alpha')
  await click(env.container.querySelectorAll('[role=tab]')[1])
  assert.equal(env.container.querySelector('input').value, 'Beta')
  assert.equal(snapshot.fields.a, 'Edited Alpha')
  assert.equal(snapshot.fields.b, 'Beta')
  await act(async () => changeInput(env.container.querySelector('input'), 'Edited Beta'))
  await click(env.container.querySelectorAll('[role=tab]')[0])
  assert.equal(env.container.querySelector('input').value, 'Edited Alpha')
  await unmount()
  await render(h(api.GenuiBlock, { spec, stateKey: 'doc:tabs', initialState: snapshot }))
  assert.equal(env.container.querySelector('input').value, 'Edited Alpha')
  await click(env.container.querySelectorAll('[role=tab]')[1])
  assert.equal(env.container.querySelector('input').value, 'Edited Beta')
})
test('direct rendering exposes unsupported components instead of a silent null', async () => {
  const spec = {items:[{type:'text',content:'Visible text'},{type:'imaginary'}]}
  await render(h(api.GenuiBlock,{spec}))
  assert(env.container.textContent.includes('Visible text'))
  const alert = env.container.querySelector('[data-genui-unsupported]')
  assert.equal(alert.getAttribute('role'),'alert')
  assert(alert.textContent.includes('imaginary'))
  assert(alert.textContent.includes('items[1]'))
})

test('G7 direct onAction waits for host success and surfaces failure', async () => {
  let resolveAck
  const calls = []
  const handler = (action, payload) => { calls.push({action, payload}); return new Promise(resolve => { resolveAck = resolve }) }
  const spec = { items: [{ type: 'button', label: 'Go', action: 'go' }] }
  await render(h(api.GenuiBlock, { spec, onAction: handler }))
  assert.equal(env.container.querySelector('button').disabled, false)
  await click(env.container.querySelector('button'))
  assert.equal(calls.length, 1)
  assert.equal(calls[0].action, 'go')
  assert(!env.container.textContent.includes('Queued'))
  assert(env.container.textContent.includes('Sending'))
  await act(async () => resolveAck({ status: 'failed', message: 'Queue unavailable' }))
  assert(env.container.textContent.includes('Queue unavailable'))
  assert(!env.container.textContent.includes('Queued'))
  await render(h(api.GenuiBlock, { spec, onAction: async () => ({status:'queued'}) }))
  await click(env.container.querySelector('button'))
  assert(env.container.textContent.includes('Queued'))
})
test('G8 allowed nested tabs render at the same depth as validation', async () => {
  let node = { type: 'text', content: 'deep leaf' }
  for (let index = 0; index < 5; index++) node = { type: 'tabs', tabs: [{label: `T${index}`, items: [node]}] }
  const processed = api.processGenuiSpec({items:[node]})
  assert.deepEqual(processed.errors, [])
  await render(h(api.GenuiBlock, { spec: processed.spec }))
  assert(env.container.textContent.includes('deep leaf'))
})
test('G8 latest radio state is published before immediate unmount, without browser storage', async () => {
  let snapshot
  Object.defineProperty(env.dom.window, 'localStorage', { configurable: true, get() { throw new Error('runtime storage forbidden') } })
  const spec = {items:[{type:'radio', group:'q', options:['One','Two']}]}
  await render(h(api.GenuiBlock, {spec, onStateChange: value => {snapshot = value}}))
  await act(async () => { env.container.querySelectorAll('input')[1].click(); root.unmount(); root = undefined })
  assert.equal(snapshot.answers.q, 'Two')
  await render(h(api.GenuiBlock, {spec, initialState:snapshot}))
  assert.equal(env.container.querySelectorAll('input')[1].checked, true)
})
test('controlled external snapshots replace values without remounting', async () => {
  const spec = {items:[{type:'input',id:'f',value:'default'}]}
  await render(h(api.GenuiBlock, {spec, initialState:{fields:{f:'first'}}}))
  const input = env.container.querySelector('input')
  await render(h(api.GenuiBlock, {spec, initialState:{fields:{f:'second'}}}))
  assert.equal(env.container.querySelector('input'), input)
  assert.equal(input.value, 'second')
})
test('secret values never appear in an initial snapshot or emitted state', async () => {
  const states = []
  const spec = {items:[{type:'input',id:'secret',inputType:'password',value:'model secret'},{type:'input',id:'public',value:'safe'}]}
  await render(h(api.GenuiBlock, {spec,initialState:{fields:{secret:'restored secret'}},onStateSnapshot:value=>states.push(value)}))
  assert.equal(env.container.querySelectorAll('input')[0].value,'')
  await act(async () => changeInput(env.container.querySelectorAll('input')[0], 'typed secret'))
  assert(states.every(state => state.fields?.secret === undefined))
  assert(states.every(state => !JSON.stringify(state.componentState ?? {}).includes('typed secret')))
})
test('presentation state for ungrouped controls survives owner snapshot round-trip', async () => {
  let snapshot
  const spec = {items:[{type:'checkbox',label:'Remember'},{type:'switch',label:'Power'}]}
  await render(h(api.GenuiBlock,{spec,onStateChange:value=>{snapshot=value}}))
  await click(env.container.querySelector('input'))
  await click(env.container.querySelector('[role=switch]'))
  await unmount()
  await render(h(api.GenuiBlock,{spec,initialState:snapshot}))
  assert.equal(env.container.querySelector('input').checked,true)
  assert.equal(env.container.querySelector('[role=switch]').getAttribute('aria-checked'),'true')
})

test('table details keep original row identity after filtering and restore expanded state', async () => {
  let snapshot
  const spec = {items:[{type:'input',id:'filter',value:'Beta'},{type:'table',columns:['Name'],rows:[['Alpha'],['Beta']],filter:'filter',details:[[{type:'input',id:'a',value:'Detail Alpha'}],[{type:'input',id:'b',value:'Detail Beta'}]]}]}
  await render(h(api.GenuiBlock,{spec,onStateChange:value=>{snapshot=value}}))
  assert(!env.container.textContent.includes('Alpha'))
  const expand = env.container.querySelector('button[aria-expanded]')
  await click(expand)
  assert.equal(env.container.querySelectorAll('input')[1].value,'Detail Beta')
  await act(async () => changeInput(env.container.querySelectorAll('input')[1],'Edited Detail Beta'))
  await unmount()
  await render(h(api.GenuiBlock,{spec,initialState:snapshot}))
  assert.equal(env.container.querySelectorAll('input')[1].value,'Edited Detail Beta')
})
test('local grading survives remount and retry clears answers and unlocks controls', async () => {
  let snapshot
  const spec = {items:[{type:'radio',group:'q',options:['One','Two'],answer:1},{type:'submit',label:'Grade',groups:['q']}]}
  await render(h(api.GenuiBlock,{spec,onStateChange:value=>{snapshot=value}}))
  await click(env.container.querySelectorAll('input')[1])
  await click(env.container.querySelector('button'))
  assert.equal(env.container.querySelector('input').disabled,true)
  await unmount()
  await render(h(api.GenuiBlock,{spec,initialState:snapshot}))
  assert(env.container.querySelector('[data-genui-grade]'))
  await click(env.container.querySelector('button'))
  assert.equal(env.container.querySelector('input').disabled,false)
  assert.equal(env.container.querySelectorAll('input')[1].checked,false)
})

test('G10 series-only preset categories survive all axis-based shorthand presets', () => {
  for (const preset of ['bar','line','area','bigline']) {
    const option = api.presetOption({type:'echart',preset,series:[{label:'Sales',data:[{label:'Jan',value:10},{label:'Feb',value:20}]}]})
    assert.deepEqual(option.xAxis.data, ['Jan','Feb'])
    assert.deepEqual(option.series[0].data, [10,20])
  }
})
test('G10 changing a core chart to radar reinitializes the engine and disposes both instances', async () => {
  const created = [], disposed = []
  api.setGenuiAssetLoader(async name => ({createChart: async (_el, option) => {
    created.push(name)
    return {setOption() {},resize() {},dispose() {disposed.push(name)}}
  }}))
  const data = [{label:'A',value:10}]
  await render(h(api.EChartNode, {node:{type:'echart',preset:'bar',data}}))
  await render(h(api.EChartNode, {node:{type:'echart',preset:'radar',data}}))
  assert.deepEqual(created, ['echarts-core','echarts-full'])
  assert.deepEqual(disposed, ['echarts-core'])
  await unmount()
  assert.deepEqual(disposed, ['echarts-core','echarts-full'])
})
async function freshDiagnosticsApi() {
  return loadGenui(`
    export { GenuiBlock } from './genui/client/GenuiBlock.tsx'
    export { setGenuiAssetLoader } from './genui/client/asset-loader.ts'
    export { setLocale } from './genui/client/i18n/runtime.ts'
  `)
}
async function settleUntil(predicate) {
  for (let attempt = 0; attempt < 40 && !predicate(); attempt++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)) })
  assert(predicate(), 'async render result was not observed')
}
test('rejected EChart bundle signals source/path failure once and source removal clears it', async () => {
  const local = await freshDiagnosticsApi(), snapshots = []
  local.setLocale('en')
  let loads = 0
  local.setGenuiAssetLoader(async () => { loads++; throw new Error('Host bundle refused') })
  const spec = {items:[{type:'input',id:'n',value:'7'},{type:'echart',preset:'bar',data:[{label:'A',value:1}]}]}
  const callback = snapshot => snapshots.push(snapshot)
  await render(h(local.GenuiBlock,{spec,diagnosticSourceId:'source-a',onRenderDiagnostics:callback}))
  const failure = snapshots.at(-1)
  assert.equal(failure.sourceId,'source-a')
  assert.deepEqual(failure.diagnostics,[{code:'engine-error',component:'echart',path:'items[1]',message:'Host bundle refused'}])
  assert(env.container.querySelector('[role=alert]').textContent.includes('Host bundle refused'))
  const count = snapshots.length
  await render(h(local.GenuiBlock,{spec,diagnosticSourceId:'source-a',onRenderDiagnostics:value=>snapshots.push(value)}))
  assert.equal(loads,1)
  assert.equal(snapshots.length,count)
  const input = env.container.querySelector('input')
  await render(h(local.GenuiBlock,{spec:{items:[spec.items[0]]},diagnosticSourceId:'source-b',onRenderDiagnostics:callback}))
  assert.equal(env.container.querySelector('input'),input)
  assert.equal(input.value,'7')
  assert(snapshots.some(snapshot => snapshot.sourceId === 'source-a' && snapshot.diagnostics.length === 0))
  assert.deepEqual(snapshots.at(-1),{sourceId:'source-b',diagnostics:[]})
  await unmount()
  assert.deepEqual(snapshots.at(-1),{sourceId:'source-b',diagnostics:[]})
})
test('EChart option failures signal once and changed option recovers without remount', async () => {
  const local = await freshDiagnosticsApi(), snapshots = [], updates = []
  local.setLocale('en')
  local.setGenuiAssetLoader(async () => ({createChart:() => ({setOption(option) { updates.push(option); if (option.fail) throw new Error('Option rejected') },resize(){},dispose(){}})}))
  const bad = {items:[{type:'echart',option:{fail:true}}]}
  const callback = value=>snapshots.push(value)
  await render(h(local.GenuiBlock,{spec:bad,diagnosticSourceId:'same',onRenderDiagnostics:callback}))
  assert.equal(updates.length,1)
  assert.equal(snapshots.at(-1).diagnostics[0].message,'Option rejected')
  const canvas = env.container.querySelector('[role=img]')
  await render(h(local.GenuiBlock,{spec:{items:[{type:'echart',option:{series:[]}}]},diagnosticSourceId:'same',onRenderDiagnostics:callback}))
  assert.equal(env.container.querySelector('[role=img]'),canvas)
  assert.equal(updates.length,2)
  assert.deepEqual(snapshots.at(-1).diagnostics,[])
  assert.equal(env.container.querySelector('[role=alert]'),null)
})
test('Mermaid and Three caught failures aggregate and clear after source recovery', async () => {
  const local = await freshDiagnosticsApi(), snapshots = []
  local.setLocale('en')
  Object.defineProperty(document,'hidden',{configurable:true,value:false})
  let failMermaid = true, failThree = true
  local.setGenuiAssetLoader(async name => name === 'mermaid' ? {renderMermaid:async () => {if(failMermaid) throw new Error('Mermaid layout failed');return '<svg></svg>'}} : {mountScene:async () => {if(failThree) throw new Error('WebGL unavailable');return ()=>{}}})
  const callback = value => snapshots.push(value)
  const spec = {items:[{type:'mermaid',code:'flowchart TD\nA-->B'},{type:'scene3d',meshes:[{shape:'box'}]}]}
  await render(h(local.GenuiBlock,{spec,diagnosticSourceId:'engines',onRenderDiagnostics:callback}))
  await settleUntil(()=>snapshots.at(-1)?.diagnostics.length === 2)
  assert.deepEqual(snapshots.at(-1).diagnostics.map(d=>d.component).sort(),['mermaid','scene3d'])
  assert.equal(env.container.querySelectorAll('[role=alert]').length,2)
  failMermaid = false; failThree = false
  await render(h(local.GenuiBlock,{spec:{items:[{type:'mermaid',code:'flowchart TD\nB-->C'},{type:'scene3d',meshes:[{shape:'sphere'}]}]},diagnosticSourceId:'engines',onRenderDiagnostics:callback}))
  await settleUntil(()=>env.container.querySelector('[data-genui-mermaid]') !== null)
  assert.deepEqual(snapshots.at(-1).diagnostics,[])
})
test('stale Three rejection after source change or unmount never repopulates diagnostics', async () => {
  const local = await freshDiagnosticsApi(), snapshots = [], pending = []
  local.setGenuiAssetLoader(async () => ({mountScene:() => new Promise((resolve,reject)=>pending.push({resolve,reject}))}))
  const callback = value=>snapshots.push(value)
  const spec = {items:[{type:'scene3d',meshes:[{shape:'box'}]}]}
  await render(h(local.GenuiBlock,{spec,diagnosticSourceId:'old',onRenderDiagnostics:callback}))
  await render(h(local.GenuiBlock,{spec:{items:[{type:'text',content:'new'}]},diagnosticSourceId:'new',onRenderDiagnostics:callback}))
  await act(async()=>pending[0].reject(new Error('late stale rejection')))
  assert.deepEqual(snapshots.at(-1),{sourceId:'new',diagnostics:[]})
  await render(h(local.GenuiBlock,{spec,diagnosticSourceId:'third',onRenderDiagnostics:callback}))
  await unmount()
  const count = snapshots.length
  await act(async()=>pending[1].reject(new Error('late unmounted rejection')))
  assert.equal(snapshots.length,count)
})
test('Plot partial sampling failures signal, localize chrome and clear after valid source', async () => {
  const local = await freshDiagnosticsApi(), snapshots = []
  local.setLocale('en')
  const callback = value=>snapshots.push(value)
  await render(h(local.GenuiBlock,{spec:{items:[{type:'plot',series:[{expr:'x'},{expr:'invalid(x)'}]}]},diagnosticSourceId:'plot',onRenderDiagnostics:callback}))
  assert.equal(snapshots.at(-1).diagnostics[0].code,'plot-error')
  assert(env.container.querySelector('[role=alert]').textContent.includes('invalid(x)'))
  assert(env.container.querySelector('svg'))
  assert(env.container.textContent.includes('wheel to zoom'))
  await render(h(local.GenuiBlock,{spec:{items:[{type:'plot',series:[{expr:'a*x',params:[{name:'a',value:1,animateTo:2}]}]}]},diagnosticSourceId:'plot',onRenderDiagnostics:callback}))
  assert.deepEqual(snapshots.at(-1).diagnostics,[])
  assert(env.container.textContent.includes('Parameters'))
  assert(env.container.textContent.includes('Play animation'))
  assert(!/[\p{Script=Han}]/u.test(env.container.textContent))
})
test('debounced slider dispatch is cancelled when the source revision changes', async () => {
  const calls = []
  const first = {items:[{type:'slider',id:'s',min:0,max:10,value:1,action:'slide'}]}
  const onAction = async (...args)=>{calls.push(args);return {status:'queued'}}
  await render(h(api.GenuiBlock,{spec:first,diagnosticSourceId:'first',onAction}))
  await act(async()=>changeInput(env.container.querySelector('input'),'7'))
  await render(h(api.GenuiBlock,{spec:{items:[{type:'slider',id:'s',min:0,max:10,value:1,action:'slide'}]},diagnosticSourceId:'second',onAction}))
  await act(async()=>{await new Promise(resolve=>setTimeout(resolve,330))})
  assert.deepEqual(calls,[])
})

test('G10 late 3D mount results are disposed after update and unmount', async () => {
  const mounts = []
  api.setGenuiAssetLoader(async () => ({mountScene: (element, scene) => new Promise(resolve => mounts.push({element,scene,resolve}))}))
  const node = shape => ({type:'scene3d',meshes:[{shape}]})
  await render(h(api.Scene3DNode, {node:node('box')}))
  await render(h(api.Scene3DNode, {node:node('sphere')}))
  assert.equal(mounts.length,2)
  const active = new Set()
  const finish = index => {active.add(index);mounts[index].resolve(() => active.delete(index))}
  await act(async () => finish(0))
  assert.equal(active.size,0)
  await act(async () => finish(1))
  assert.deepEqual([...active],[1])
  await unmount()
  assert.equal(active.size,0)
})

test('DiagramNode translates legend labels and desc via i18n locale', async () => {
  const spec = {
    items: [{
      type: 'diagram',
      kind: 'architecture',
      nodes: [
        { id: 'a', label: 'Gateway', type: 'focal', x: 40, y: 40 },
        { id: 'b', label: 'Worker', type: 'backend', x: 240, y: 40 },
      ],
      edges: [{ from: 'a', to: 'b', kind: 'solid' }],
    }],
  }
  try {
    api.setLocale('zh')
    await render(h(api.GenuiBlock, { spec }))
    assert(env.container.textContent.includes('图例'))
    assert(env.container.textContent.includes('核心节点'))
    assert(env.container.textContent.includes('后端服务'))
    assert(env.container.querySelector('svg desc')?.textContent.includes('包含 2 个节点'))

    api.setLocale('en')
    await render(h(api.GenuiBlock, { spec }))
    assert(env.container.textContent.includes('LEGEND'))
    assert(env.container.textContent.includes('Focal'))
    assert(env.container.textContent.includes('Backend'))
    assert(env.container.querySelector('svg desc')?.textContent.includes('2 nodes and 1 connectors'))
  } finally {
    api.setLocale('en')
  }
})

test('EChartNode updates colors on live theme switch without resetting dataZoom bounds, updates wordCloud items, and skips full options', async () => {
  const created = [], disposed = [], calls = []
  const local = await loadGenui(`
    export { EChartNode } from './genui/client/EChartNode.tsx'
    export { setGenuiAssetLoader } from './genui/client/asset-loader.ts'
    export { setLocale } from './genui/client/i18n/runtime.ts'
  `)
  local.setLocale('en')
  local.setGenuiAssetLoader(async name => ({
    createChart: async () => {
      created.push(name)
      return {
        setOption(option, notMerge) { calls.push({ name, option, notMerge }) },
        resize() {},
        dispose() { disposed.push(name) },
      }
    },
  }))
  const tokens = [
    '--dsw-alias-label-primary', '--dsw-alias-label-secondary', '--dsw-alias-label-tertiary',
    '--dsw-alias-border-l1', '--dsw-alias-bg-layer-1', '--dsw-static-deepseek-400',
  ]
  const setTokens = values => {
    for (const [k, v] of Object.entries(values)) {
      document.documentElement.style.setProperty(k, v)
      document.body.style.setProperty(k, v)
    }
  }
  const flushMutations = () => act(async () => { await new Promise(resolve => queueMicrotask(resolve)) })
  try {
    setTokens({
      '--dsw-alias-label-primary': '#111111',
      '--dsw-alias-label-secondary': '#333333',
      '--dsw-alias-label-tertiary': '#555555',
      '--dsw-alias-border-l1': '#dddddd',
      '--dsw-alias-bg-layer-1': '#ffffff',
      '--dsw-static-deepseek-400': '#2266dd',
    })
    const data = [{ label: 'Jan', value: 10 }, { label: 'Feb', value: 20 }]
    await render(h(local.EChartNode, { node: { type: 'echart', preset: 'bigline', data } }))
    assert.equal(created.length, 1)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].notMerge, true)
    assert.equal(calls[0].option.textStyle.color, '#333333')

    // Live switch to dark theme tokens.
    document.documentElement.dataset.theme = 'dark'
    document.body.setAttribute('data-ds-dark-theme', '')
    setTokens({
      '--dsw-alias-label-primary': '#f0f0f0',
      '--dsw-alias-label-secondary': '#c0c0c0',
      '--dsw-alias-label-tertiary': '#909090',
      '--dsw-alias-border-l1': '#2a2d36',
      '--dsw-alias-bg-layer-1': '#181a20',
      '--dsw-static-deepseek-400': '#77aaff',
    })
    await flushMutations()
    assert.equal(created.length, 1)
    assert.equal(disposed.length, 0)
    assert.equal(calls.length, 2)
    assert.equal(calls[1].notMerge, undefined)
    assert.equal(calls[1].option.color[0], '#77aaff')
    assert.equal(calls[1].option.textStyle.color, '#c0c0c0')
    assert.equal(calls[1].option.tooltip.backgroundColor, '#181a20')
    assert.equal(calls[1].option.tooltip.borderColor, '#2a2d36')
    assert.equal(calls[1].option.xAxis.axisLabel.color, '#909090')
    assert.deepEqual(calls[1].option.dataZoom[0], {})
    assert.equal(calls[1].option.dataZoom[1].borderColor, '#2a2d36')
    assert.equal(calls[1].option.dataZoom[1].start, undefined)
    assert.equal(calls[1].option.dataZoom[1].end, undefined)
    assert.equal(calls[1].option.series, undefined)

    // wordCloud updates per-item textStyle.color on theme switch.
    calls.length = 0
    await render(h(local.EChartNode, { node: { type: 'echart', preset: 'wordCloud', data } }))
    assert.equal(calls.length, 1)
    assert.equal(calls[0].option.series[0].data[0].textStyle.color, '#77aaff')
    delete document.documentElement.dataset.theme
    document.body.removeAttribute('data-ds-dark-theme')
    setTokens({ '--dsw-static-deepseek-400': '#1144aa' })
    await flushMutations()
    assert.equal(calls.length, 2)
    assert.equal(calls[1].notMerge, undefined)
    assert.equal(calls[1].option.series[0].data[0].name, 'Jan')
    assert.equal(calls[1].option.series[0].data[0].textStyle.color, '#1144aa')

    // Custom full `option` charts stay excluded from host token patching.
    calls.length = 0
    await render(h(local.EChartNode, { node: { type: 'echart', option: { series: [{ type: 'bar', data: [1, 2] }] } } }))
    assert.equal(calls.length, 1)
    document.documentElement.dataset.theme = 'dark'
    setTokens({ '--dsw-alias-label-primary': '#ffffff', '--dsw-static-deepseek-400': '#99ccff' })
    await flushMutations()
    assert.equal(calls.length, 1)
  } finally {
    delete document.documentElement.dataset.theme
    document.body.removeAttribute('data-ds-dark-theme')
    for (const k of tokens) {
      document.documentElement.style.removeProperty(k)
      document.body.style.removeProperty(k)
    }
  }
})

test('MapNode switches styles in place via setStyle and map-core restores routes and themes offlineMapStyle', async () => {
  const events = []
  const local = await loadGenui(`
    export { MapNode } from './genui/client/blocks/map.tsx'
    export { setGenuiMapConfig } from './genui/client/map-config.ts'
    export { setGenuiAssetLoader } from './genui/client/asset-loader.ts'
    export { setLocale } from './genui/client/i18n/runtime.ts'
  `)
  local.setLocale('en')
  local.setGenuiAssetLoader(async () => ({
    mountMap(_container, _node, _selected, options) {
      events.push(['mount', options.config])
      options.onReady()
      return {
        update() {},
        setStyle(config) { events.push(['setStyle', config]) },
        select() {},
        reset() {},
        zoom() {},
        resize() {},
        destroy() { events.push(['destroy']) },
      }
    },
  }))
  const lightConfig = { style: { version: 8, sources: { carto: { tiles: ['light_all'] } }, layers: [] } }
  const darkConfig = { style: { version: 8, sources: { carto: { tiles: ['dark_all'] } }, layers: [] } }
  try {
    local.setGenuiMapConfig(lightConfig)
    await render(h(local.MapNode, { node: { type: 'map', locations: [{ id: 'a', label: 'A', coordinates: [139, 35] }] } }))
    assert.deepEqual(events, [['mount', lightConfig]])
    await act(async () => { local.setGenuiMapConfig(darkConfig) })
    assert.deepEqual(events, [['mount', lightConfig], ['setStyle', darkConfig]])
    await unmount()
    assert.deepEqual(events.at(-1), ['destroy'])
  } finally {
    local.setGenuiMapConfig(undefined)
  }

  // Verify map-core offlineMapStyle dark/light awareness and setStyle route restoration.
  const maps = []
  const mapCore = await loadGenui(`
    export { mountMap, offlineMapStyle } from './genui/client/map-core.ts'
  `, [{
    name: 'mock-maplibre-core',
    setup(build) {
      build.onResolve({ filter: /^maplibre-gl$/ }, () => ({ path: 'mock-maplibre', namespace: 'mock-maplibre' }))
      build.onLoad({ filter: /.*/, namespace: 'mock-maplibre' }, () => ({
        loader: 'js',
        contents: `
          export function setWorkerUrl() {}
          export class Map {
            constructor(options) { this.options = options; this.style = options.style; this.handlers = {}; this.sources = {}; this.layers = {}; globalThis.__testCoreMaps.push(this); }
            on(type, fn) { this.handlers[type] = fn; return this; }
            off(type) { delete this.handlers[type]; return this; }
            setStyle(style) { this.style = style; this.sources = {}; this.layers = {}; }
            getSource(id) { return this.sources[id]; }
            addSource(id, source) { this.sources[id] = { ...source, setData(data) { this.data = data; } }; }
            addLayer(layer) { this.layers[layer.id] = layer; }
            jumpTo() {} fitBounds() {} easeTo() {} zoomTo() {} getZoom() { return 4; } resize() {} remove() { this.removed = true; }
          }
          export class Marker {
            constructor(options) { this.options = options; }
            setLngLat(coords) { this.coords = coords; return this; }
            addTo() { return this; }
            remove() {}
          }
        `,
      }))
      build.onResolve({ filter: /maplibre-resources\.ts$/ }, () => ({ path: 'mock-resources', namespace: 'mock-resources' }))
      build.onLoad({ filter: /.*/, namespace: 'mock-resources' }, () => ({
        loader: 'js',
        contents: 'export const maplibreCss = ""; export const maplibreWorker = "self.onmessage=()=>{}";',
      }))
    },
  }])
  globalThis.__testCoreMaps = maps
  const prevCreateObjectURL = URL.createObjectURL
  const prevRevokeObjectURL = URL.revokeObjectURL
  URL.createObjectURL = () => 'blob:test-worker'
  URL.revokeObjectURL = () => {}
  try {
    delete document.documentElement.dataset.theme
    document.body.removeAttribute('data-ds-dark-theme')
    assert.equal(mapCore.offlineMapStyle().layers[0].paint['background-color'], '#eef2f6')
    document.documentElement.dataset.theme = 'dark'
    assert.equal(mapCore.offlineMapStyle().layers[0].paint['background-color'], '#1a1d24')
    delete document.documentElement.dataset.theme
    document.body.setAttribute('data-ds-dark-theme', '')
    assert.equal(mapCore.offlineMapStyle().layers[0].paint['background-color'], '#1a1d24')
    document.body.removeAttribute('data-ds-dark-theme')

    const container = document.createElement('div')
    const node = {
      type: 'map',
      locations: [{ id: 'a', label: 'A', coordinates: [139, 35] }],
      routes: [{ id: 'r1', label: 'Route', coordinates: [[139, 35], [140, 36]] }],
    }
    const ctrl = mapCore.mountMap(container, node, '', {
      config: lightConfig,
      onSelect() {}, onError() {}, onReady() {}, markerLabel: l => l,
    })
    const map = maps[0]
    map.handlers.load()
    assert.ok(map.sources.__genui_routes)
    assert.ok(map.layers.__genui_routes)
    ctrl.setStyle(darkConfig)
    assert.equal(map.style, darkConfig.style)
    assert.equal(map.sources.__genui_routes, undefined)
    // Updating before style.load must not add routes prematurely.
    ctrl.update(node, '')
    assert.equal(map.sources.__genui_routes, undefined)
    // style.load restores the ROUTES GeoJSON source and layer.
    map.handlers['style.load']()
    assert.ok(map.sources.__genui_routes)
    assert.ok(map.layers.__genui_routes)
    assert.deepEqual(map.sources.__genui_routes.data.features[0].geometry.coordinates, [[139, 35], [140, 36]])
    ctrl.destroy()
  } finally {
    delete globalThis.__testCoreMaps
    delete document.documentElement.dataset.theme
    document.body.removeAttribute('data-ds-dark-theme')
    URL.createObjectURL = prevCreateObjectURL
    URL.revokeObjectURL = prevRevokeObjectURL
  }
})

test('EChartNode debounces ResizeObserver via RAF, cancels pending frame and disposes on unmount, and reads menu/layer tokens for tooltip', async () => {
  const OriginalResizeObserver = globalThis.ResizeObserver
  let resizeCallback = null
  let disconnected = 0
  let resizeCalls = 0
  let disposeCalls = 0
  const queuedFrames = new Map()
  let nextFrameId = 10
  const originalRaf = globalThis.requestAnimationFrame
  const originalCancel = globalThis.cancelAnimationFrame
  const cancelledIds = []
  globalThis.ResizeObserver = class {
    constructor(callback) { resizeCallback = callback }
    observe() {}
    disconnect() { disconnected++ }
  }
  globalThis.requestAnimationFrame = callback => {
    const id = nextFrameId++
    queuedFrames.set(id, callback)
    return id
  }
  globalThis.cancelAnimationFrame = id => {
    cancelledIds.push(id)
    queuedFrames.delete(id)
  }
  try {
    document.body.style.setProperty('--dsw-specific-menu', 'rgb(30, 35, 45)')
    document.body.style.setProperty('--dsw-alias-border-l3', 'rgb(90, 95, 110)')
    const host = document.createElement('div')
    env.container.appendChild(host)
    const local = await loadGenui(`
      export { EChartNode, presetOption } from './genui/client/EChartNode.tsx'
      export { setGenuiAssetLoader } from './genui/client/asset-loader.ts'
    `)
    const opt = local.presetOption({ type: 'echart', preset: 'bar', data: [{ label: 'A', value: 1 }] }, host)
    assert.equal(opt.tooltip.backgroundColor, 'rgb(30, 35, 45)')
    assert.equal(opt.tooltip.borderColor, 'rgb(90, 95, 110)')

    local.setGenuiAssetLoader(async () => ({
      createChart: async () => ({
        setOption() {},
        resize() { resizeCalls++ },
        dispose() { disposeCalls++ },
      }),
    }))
    await render(h(local.EChartNode, { node: { type: 'echart', preset: 'bar', data: [{ label: 'A', value: 1 }] } }))
    assert.ok(resizeCallback !== null)

    // Burst ResizeObserver events coalesce into the latest RAF callback.
    resizeCallback()
    resizeCallback()
    resizeCallback()
    assert.equal(resizeCalls, 0)
    assert.equal(queuedFrames.size, 1)
    assert.equal(cancelledIds.length, 2)

    const [firstFrame] = [...queuedFrames.values()]
    queuedFrames.clear()
    firstFrame(performance.now())
    assert.equal(resizeCalls, 1)

    // Pending RAF is cancelled cleanly on unmount alongside disconnect() and dispose().
    resizeCallback()
    assert.equal(queuedFrames.size, 1)
    await unmount()
    assert.equal(queuedFrames.size, 0)
    assert.equal(disconnected, 1)
    assert.equal(disposeCalls, 1)
    assert.equal(resizeCalls, 1)
  } finally {
    document.body.style.removeProperty('--dsw-specific-menu')
    document.body.style.removeProperty('--dsw-alias-border-l3')
    globalThis.ResizeObserver = OriginalResizeObserver
    globalThis.requestAnimationFrame = originalRaf
    globalThis.cancelAnimationFrame = originalCancel
  }
})

test('Diagram layout computes tree depths, breaks cycles, includes zones, routes all quadrants, and fans shared ports', async () => {
  const local = await loadGenui(`
    export { resolveLayout } from './genui/client/blocks/diagram/layout.ts'
    export { orthogonalPath, fanPoint } from './genui/client/blocks/diagram/geometry.ts'
    export { DiagramNode } from './genui/client/blocks/diagram/index.tsx'
    export { setLocale } from './genui/client/i18n/runtime.ts'
  `)
  local.setLocale('en')

  // Multi-level tree: depth increases downward and sibling subtrees keep GAP spacing.
  const treeSpec = {
    type: 'diagram',
    kind: 'tree',
    nodes: [
      { id: 'r', label: 'Root' },
      { id: 'a', label: 'A' },
      { id: 'b', label: 'B' },
      { id: 'a1', label: 'A1' },
    ],
    edges: [
      { from: 'r', to: 'a' },
      { from: 'r', to: 'b' },
      { from: 'a', to: 'a1' },
    ],
    zones: [{ label: 'Outer', x: 500, y: 400, w: 200, h: 150 }],
  }
  const parents = new Map([['a', 'r'], ['b', 'r'], ['a1', 'a']])
  const treeLayout = local.resolveLayout(treeSpec, id => parents.get(id))
  const byId = new Map(treeLayout.nodes.map(entry => [entry.node.id, entry.box]))
  assert(byId.get('a').y > byId.get('r').y, 'child must sit below root')
  assert(byId.get('a1').y > byId.get('a').y, 'grandchild must sit below child')
  assert(byId.get('b').x >= byId.get('a').x + byId.get('a').w + 32, 'siblings must retain GAP spacing')
  assert(treeLayout.width >= 740, 'canvas width must include outer zones')
  assert(treeLayout.height >= 590, 'canvas height must include outer zones')

  // Pure cycle terminates cleanly and places every node at finite non-overlapping coordinates.
  const cycleParents = new Map([['x', 'y'], ['y', 'x']])
  const cycleLayout = local.resolveLayout({
    type: 'diagram',
    kind: 'tree',
    nodes: [{ id: 'x', label: 'X' }, { id: 'y', label: 'Y' }],
    edges: [{ from: 'x', to: 'y' }, { from: 'y', to: 'x' }],
  }, id => cycleParents.get(id))
  assert.equal(cycleLayout.nodes.length, 2)
  assert.notEqual(cycleLayout.nodes[0].box.y, cycleLayout.nodes[1].box.y)

  // Orthogonal path signs and radius clamping across reverse/upward/short/mixed cases.
  assert.equal(
    local.orthogonalPath({ x: 100, y: 60, port: 'left' }, { x: 0, y: 0, port: 'right' }),
    'M 100 60 H 58 Q 50 60 50 52 V 8 Q 50 0 42 0 H 0',
  )
  assert.equal(
    local.orthogonalPath({ x: 0, y: 0, port: 'right' }, { x: 10, y: 6, port: 'left' }),
    'M 0 0 H 2 Q 5 0 5 3 V 3 Q 5 6 8 6 H 10',
  )
  assert.equal(
    local.orthogonalPath({ x: 100, y: 60, port: 'top' }, { x: 0, y: 0, port: 'bottom' }),
    'M 100 60 V 38 Q 100 30 92 30 H 8 Q 0 30 0 22 V 0',
  )
  assert.equal(
    local.orthogonalPath({ x: 100, y: 60, port: 'left' }, { x: 0, y: 0, port: 'bottom' }),
    'M 100 60 H 8 Q 0 60 0 52 V 0',
  )

  // Shared-port multi-edges fan cleanly along the source box edge.
  await render(h(local.DiagramNode, {
    node: {
      type: 'diagram',
      kind: 'architecture',
      nodes: [
        { id: 'src', label: 'Src', x: 40, y: 120, w: 128, h: 64 },
        { id: 't1', label: 'Top', x: 280, y: 40, w: 128, h: 64 },
        { id: 't2', label: 'Bot', x: 280, y: 200, w: 128, h: 64 },
      ],
      edges: [
        { from: 'src', to: 't1' },
        { from: 'src', to: 't2' },
      ],
    },
  }))
  const paths = [...env.container.querySelectorAll('svg path[marker-end]')].map(el => el.getAttribute('d'))
  assert.equal(paths.length, 2)
  const starts = paths.map(d => /^M ([^ ]+ [^ ]+)/.exec(d)?.[1])
  assert.notEqual(starts[0], starts[1], 'shared right-port edges must fan to distinct attach points')
})

test('PlotBlock caches initialView and keeps native wheel listener stable across parameter updates', async () => {
  const local = await loadGenui(`
    export { PlotBlock } from './genui/client/PlotBlock.tsx'
    export { setLocale } from './genui/client/i18n/runtime.ts'
  `)
  local.setLocale('en')
  let wheelAdds = 0
  const origAdd = env.dom.window.EventTarget.prototype.addEventListener
  env.dom.window.EventTarget.prototype.addEventListener = function (type, listener, options) {
    if (type === 'wheel' && this.tagName?.toLowerCase() === 'svg') wheelAdds++
    return origAdd.call(this, type, listener, options)
  }
  try {
    const series = [{ expr: 'a*x', label: 'Linear', params: [{ name: 'a', value: 1, min: 0, max: 5, step: 0.5 }] }]
    await render(h(local.PlotBlock, { series, xMin: -5, xMax: 5 }))
    assert.equal(wheelAdds, 1)
    const slider = env.container.querySelector('input[type="range"]')
    await act(async () => changeInput(slider, '3'))
    await act(async () => changeInput(slider, '4.5'))
    assert.equal(wheelAdds, 1, 'parameter slider drags must not re-attach wheel listener')
    const svg = env.container.querySelector('svg')
    const plainWheel = new env.dom.window.WheelEvent('wheel', { deltaY: 120, cancelable: true })
    svg.dispatchEvent(plainWheel)
    assert.equal(plainWheel.defaultPrevented, false)
    const ctrlWheel = new env.dom.window.WheelEvent('wheel', { deltaY: 120, ctrlKey: true, cancelable: true })
    await act(async () => { svg.dispatchEvent(ctrlWheel) })
    assert.equal(ctrlWheel.defaultPrevented, true)
  } finally {
    env.dom.window.EventTarget.prototype.addEventListener = origAdd
  }
})

test('scene3d-core disposes GPU resources, adapts GridHelper theme, guards invalid colors, and requires Ctrl/Cmd for wheel', async () => {
  const stats = { geoDisposed: 0, matDisposed: 0, gridDisposed: 0, rendererDisposed: 0, contextLost: 0, gridColors: [] }
  globalThis.__testThreeStats = stats
  const sceneCore = await loadGenui(`
    export { mountScene } from './genui/client/scene3d-core.ts'
  `, [{
    name: 'mock-three-core',
    setup(build) {
      build.onResolve({ filter: /^three$/ }, () => ({ path: 'mock-three', namespace: 'mock-three' }))
      build.onLoad({ filter: /.*/, namespace: 'mock-three' }, () => ({
        loader: 'js',
        contents: `
          const stats = globalThis.__testThreeStats;
          export class WebGLRenderer {
            constructor() { this.domElement = document.createElement('canvas'); }
            setSize() {}
            setPixelRatio() {}
            render() {}
            dispose() { stats.rendererDisposed++; }
            forceContextLoss() { stats.contextLost++; }
          }
          export class PerspectiveCamera {
            constructor() { this.position = { set() {} }; }
            lookAt() {}
            updateProjectionMatrix() {}
          }
          export class Scene {
            add() {}
          }
          export class Color {
            constructor(v) {
              if (v === 'not-a-valid-color') throw new Error('Invalid color');
              this.value = v;
            }
          }
          export class AmbientLight {}
          export class DirectionalLight { constructor() { this.position = { set() {} }; } }
          export class GridHelper {
            constructor(_size, _div, c1, c2) { stats.gridColors.push([c1, c2]); }
            dispose() { stats.gridDisposed++; }
          }
          class BaseGeo { dispose() { stats.geoDisposed++; } }
          export class BoxGeometry extends BaseGeo {}
          export class SphereGeometry extends BaseGeo {}
          export class ConeGeometry extends BaseGeo {}
          export class CylinderGeometry extends BaseGeo {}
          export class TorusGeometry extends BaseGeo {}
          export class MeshStandardMaterial { dispose() { stats.matDisposed++; } }
          export class Mesh {
            constructor(g, m) {
              this.geometry = g; this.material = m;
              this.position = { set() {} };
              this.rotation = { set() {} };
              this.scale = { set() {}, setScalar() {} };
            }
          }
        `,
      }))
    },
  }])
  try {
    delete document.documentElement.dataset.theme
    document.body.removeAttribute('data-ds-dark-theme')
    const host = document.createElement('div')
    env.container.appendChild(host)
    const disposeLight = await sceneCore.mountScene(host, {
      type: 'scene3d',
      meshes: [
        { shape: 'box', color: 'not-a-valid-color' },
        { shape: 'sphere', color: '#4f8ef7' },
      ],
    })
    assert.deepEqual(stats.gridColors[0], [0xc2cad6, 0xdce2eb])
    const canvas = host.querySelector('canvas')
    const plainWheel = new env.dom.window.WheelEvent('wheel', { deltaY: 100, cancelable: true })
    canvas.dispatchEvent(plainWheel)
    assert.equal(plainWheel.defaultPrevented, false, 'plain wheel must not hijack conversation scroll')
    const ctrlWheel = new env.dom.window.WheelEvent('wheel', { deltaY: 100, ctrlKey: true, cancelable: true })
    canvas.dispatchEvent(ctrlWheel)
    assert.equal(ctrlWheel.defaultPrevented, true, 'Ctrl+wheel must zoom 3D camera')
    disposeLight()
    assert.equal(stats.geoDisposed, 2)
    assert.equal(stats.matDisposed, 2)
    assert.equal(stats.gridDisposed, 1)
    assert.equal(stats.rendererDisposed, 1)
    assert.equal(stats.contextLost, 1)

    document.documentElement.dataset.theme = 'dark'
    const disposeDark = await sceneCore.mountScene(host, { type: 'scene3d', meshes: [{ shape: 'box' }] })
    assert.deepEqual(stats.gridColors[1], [0x3a4152, 0x232a38])
    disposeDark()
  } finally {
    delete globalThis.__testThreeStats
    delete document.documentElement.dataset.theme
    document.body.removeAttribute('data-ds-dark-theme')
  }
})

test('EChartNode sanitizes direct raw options and ignores non-stylesheet document.head mutations', async () => {
  const local = await loadGenui(`
    export { EChartNode } from './genui/client/EChartNode.tsx'
    export { setGenuiAssetLoader } from './genui/client/asset-loader.ts'
    export { setLocale } from './genui/client/i18n/runtime.ts'
  `)
  local.setLocale('en')
  const received = []
  local.setGenuiAssetLoader(async () => ({
    createChart: async (_el, option) => {
      received.push(option)
      return {
        setOption(next) { received.push(next) },
        resize() {},
        dispose() {},
      }
    },
  }))
  const flushMutations = () => act(async () => { await new Promise(resolve => queueMicrotask(resolve)) })

  // Direct caller with raw unsafe option (tooltip array + html injection) is sanitized.
  await render(h(local.EChartNode, {
    node: {
      type: 'echart',
      option: {
        tooltip: [{ renderMode: 'html', formatter: '<img src=x onerror=alert(1)>' }],
        series: [{ type: 'bar', data: [1, 2] }],
      },
    },
  }))
  assert(received.length >= 1)
  const sanitized = received.at(-1)
  assert.equal(sanitized.tooltip[0].renderMode, 'richText')
  assert.equal(sanitized.tooltip[0].formatter, undefined)

  // Non-stylesheet mutations in document.head do not trigger theme reflows on preset charts.
  received.length = 0
  await render(h(local.EChartNode, { node: { type: 'echart', preset: 'bar', data: [{ label: 'A', value: 1 }] } }))
  const baselineCalls = received.length
  const meta = document.createElement('meta')
  meta.setAttribute('name', 'genui-test-unrelated')
  document.head.appendChild(meta)
  await flushMutations()
  meta.remove()
  await flushMutations()
  assert.equal(received.length, baselineCalls)
})

test('Table CSV export includes header, respects active filter/sort, escapes CR, and localizes fallback column names', async () => {
  const local = await loadGenui(`
    export { GenuiBlock } from './genui/client/GenuiBlock.tsx'
    export { tableToCsv } from './genui/client/table-export.ts'
    export { prepareTableRows } from './genui/client/table-details.ts'
    export { setLocale } from './genui/client/i18n/runtime.ts'
  `)
  assert.equal(
    local.tableToCsv(['Name', 'Note'], [['Alpha', 'line1\r\nline2']]),
    'Name,Note\nAlpha,"line1\r\nline2"',
  )

  local.setLocale('en')
  assert.deepEqual(local.prepareTableRows({ rows: [['A', 'B'], ['OnlyOne']] }).columns, ['Column 1', 'Column 2'])
  local.setLocale('zh')
  assert.deepEqual(local.prepareTableRows({ rows: [['A', 'B'], ['OnlyOne']] }).columns, ['列1', '列2'])
  local.setLocale('en')

  let copiedText = ''
  const prevClipboard = navigator.clipboard
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: async text => { copiedText = text } },
  })
  try {
    const spec = {
      items: [
        { type: 'input', id: 'q', value: 'Item' },
        {
          type: 'table',
          columns: ['Name', 'Score'],
          rows: [['Other', 99], ['Item B', 10], ['Item A', 30]],
          filter: 'q',
          export: true,
        },
      ],
    }
    await render(h(local.GenuiBlock, { spec }))
    // Sort ascending by Name column header.
    await click(env.container.querySelectorAll('thead th button')[0])
    const csvBtn = [...env.container.querySelectorAll('button')].find(btn => btn.textContent.includes('Copy CSV'))
    assert(csvBtn)
    await click(csvBtn)
    assert.equal(copiedText, 'Name,Score\nItem A,30\nItem B,10')
  } finally {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: prevClipboard })
  }
})

test('fileAddressFor matches Windows drive paths case-insensitively while preserving file casing', async () => {
  const local = await loadGenui(`
    export { fileAddressFor } from './genui/client/file-address.ts'
  `)
  assert.equal(
    local.fileAddressFor('sess1', 'C:\\Work\\Repo', 'c:\\work\\repo\\Src\\App.tsx'),
    'dsh-resource://file/session/sess1/Src/App.tsx',
  )
  assert.equal(
    local.fileAddressFor('sess1', 'C:\\Work\\Repo\\', 'C:/WORK/REPO'),
    'dsh-resource://file/session/sess1/',
  )
})

test('asset-loader recovers after transient asset/bundle rejection and clears bundleCache on reconfiguration', async () => {
  const local = await loadGenui(`
    export {
      loadGenuiAsset,
      loadGenuiBundle,
      setGenuiAssetLoader,
      setGenuiBundleLoader,
      clearGenuiBundleCache,
    } from './genui/client/asset-loader.ts'
  `)
  let engineCalls = 0
  local.setGenuiAssetLoader(async () => {
    engineCalls++
    if (engineCalls === 1) throw new Error('transient asset failure')
    return { ok: true }
  })
  await assert.rejects(local.loadGenuiAsset('three'), /transient asset failure/)
  const recovered = await local.loadGenuiAsset('three')
  assert.deepEqual(recovered, { ok: true })
  assert.equal(engineCalls, 2)

  let bundleCalls = 0
  local.setGenuiBundleLoader(async () => {
    bundleCalls++
    if (bundleCalls === 1) throw new Error('transient bundle failure')
    return new Uint8Array([1, 2, 3])
  })
  await assert.rejects(local.loadGenuiBundle('mermaid.js'), /transient bundle failure/)
  const firstBytes = await local.loadGenuiBundle('mermaid.js')
  const secondBytes = await local.loadGenuiBundle('mermaid.js')
  assert.deepEqual(firstBytes, new Uint8Array([1, 2, 3]))
  assert.strictEqual(firstBytes, secondBytes)
  assert.equal(bundleCalls, 2)

  local.clearGenuiBundleCache()
  await local.loadGenuiBundle('mermaid.js')
  assert.equal(bundleCalls, 3)
})

test('GenuiBlock.tsx contains no raw NUL (0x00) bytes', () => {
  const bytes = readFileSync(new URL('../genui/client/GenuiBlock.tsx', import.meta.url))
  assert.equal(bytes.includes(0), false, 'GenuiBlock.tsx must use escaped \\0 instead of literal NUL byte')
})

test('ExportableGenuiBlock handles invalid spec lazily, reports export failure, and renders offline notices', async () => {
  const local = await loadGenui(`
    export { ExportableGenuiBlock } from './genui/client/artifact/ExportableGenuiBlock.tsx'
    export { setGenuiDownloadHandler } from './genui/client/artifact/download.ts'
    export { setLocale } from './genui/client/i18n/runtime.ts'
  `)
  local.setLocale('en')

  // Invalid spec renders without crashing during mount or menu toggle; error only surfaces on export click.
  const invalidSpec = { items: [{ type: 'stat', label: 'missing-value' }] }
  await render(h(local.ExportableGenuiBlock, { spec: invalidSpec }))
  const trigger = env.container.querySelector('[data-genui-export] button[aria-haspopup="menu"]')
  assert(trigger)
  assert.equal(env.container.querySelector('[aria-live="polite"]'), null)
  await click(trigger)
  assert(env.container.querySelector('[role="menu"]'))
  await click(trigger)
  assert.equal(env.container.querySelector('[role="menu"]'), null)
  assert.equal(env.container.querySelector('[aria-live="polite"]'), null)

  await click(trigger)
  const jsonBtn = [...env.container.querySelectorAll('[role="menuitem"]')].find(btn => btn.textContent.includes('GenUI JSON'))
  assert(jsonBtn)
  await click(jsonBtn)
  assert.equal(env.container.querySelector('[aria-live="polite"]')?.textContent, 'Export failed. Try again.')

  // Valid spec with external media, model actions, and map shows all three offline notices when menu opens.
  await unmount()
  const richSpec = {
    items: [
      { type: 'image', src: 'https://cdn.example/pic.png', alt: 'Pic' },
      { type: 'button', label: 'Ask model', action: 'ask' },
      { type: 'map', locations: [{ id: 'a', label: 'A', coordinates: [121, 31] }] },
    ],
  }
  await render(h(local.ExportableGenuiBlock, { spec: richSpec }))
  await click(env.container.querySelector('[data-genui-export] button[aria-haspopup="menu"]'))
  const menuText = env.container.querySelector('[role="menu"]')?.textContent ?? ''
  assert(menuText.includes('External media may not appear when this file is opened offline.'))
  assert(menuText.includes('Interactive model actions are disabled in offline HTML exports.'))
  assert(menuText.includes('Online map tiles are unavailable offline; coordinates and routes remain visible.'))
})

test('standalone writeClipboard falls back to document.execCommand when navigator.clipboard rejects', async () => {
  const local = await loadGenui(`
    export { writeClipboard } from './genui/client/standalone/primitive-adapter.tsx'
  `)
  const prevClipboard = navigator.clipboard
  const prevExecCommand = document.execCommand
  const copied = []
  let execResult = true
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: async () => { throw new Error('NotAllowedError') } },
  })
  document.execCommand = cmd => {
    assert.equal(cmd, 'copy')
    const textarea = document.querySelector('textarea')
    assert(textarea)
    copied.push(textarea.value)
    return execResult
  }
  try {
    assert.equal(await local.writeClipboard('fallback text'), true)
    assert.deepEqual(copied, ['fallback text'])
    assert.equal(document.querySelector('textarea'), null)

    execResult = false
    assert.equal(await local.writeClipboard('rejected fallback'), false)
    assert.equal(document.querySelector('textarea'), null)
  } finally {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: prevClipboard })
    document.execCommand = prevExecCommand
  }
})

test('standalone DiffBlock omits blank old/new prefix lines and wires custom labels', async () => {
  const local = await loadGenui(`
    export { DiffBlock } from './genui/client/standalone/primitive-adapter.tsx'
  `)
  let copiedText = ''
  const prevClipboard = navigator.clipboard
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: async text => { copiedText = text } },
  })
  const labels = {
    copy: 'CopyDiff',
    copied: 'DiffCopied',
    codeLabel: 'Code',
    wrapLabel: 'DoWrap',
    unwrapLabel: 'DoUnwrap',
    collapseAria: 'Collapse',
    expandAria: n => `Expand ${n}`,
    collapse: 'Less',
    expand: n => `More ${n}`,
    files: n => `Changed: ${n}`,
  }
  try {
    await render(h(local.DiffBlock, {
      labels,
      diffs: [
        { path: 'added.ts', oldText: null, newText: 'lineA' },
        { path: 'removed.ts', oldText: 'lineB', newText: '' },
      ],
    }))
    assert(env.container.textContent.includes('Changed: 2'))
    const pres = [...env.container.querySelectorAll('pre')]
    assert.equal(pres.length, 2)
    assert.equal(pres[0].textContent, '+ lineA')
    assert.equal(pres[1].textContent, '- lineB')

    const wrapBtn = [...env.container.querySelectorAll('button')].find(btn => btn.textContent === 'DoUnwrap')
    assert(wrapBtn)
    assert.equal(wrapBtn.getAttribute('aria-pressed'), 'true')
    await click(wrapBtn)
    assert.equal(wrapBtn.textContent, 'DoWrap')
    assert.equal(wrapBtn.getAttribute('aria-pressed'), 'false')

    const copyBtn = [...env.container.querySelectorAll('button')].find(btn => btn.textContent === 'CopyDiff')
    assert(copyBtn)
    await click(copyBtn)
    assert.equal(copiedText, '+ lineA')
    assert.equal(copyBtn.textContent, 'DiffCopied')
  } finally {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: prevClipboard })
  }
})

test('standalone JsonTree wires collapse/expand labels and surfaces copyFailed on clipboard rejection', async () => {
  const local = await loadGenui(`
    export { JsonTree } from './genui/client/standalone/primitive-adapter.tsx'
  `)
  const prevClipboard = navigator.clipboard
  const prevExecCommand = document.execCommand
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: async () => { throw new Error('blocked') } },
  })
  document.execCommand = () => false
  const labels = {
    copyValue: 'CopyVal',
    copyJson: 'CopyPayload',
    copyPath: 'CopyPath',
    copyPrettyJson: 'CopyPretty',
    copyCompactJson: 'CopyCompact',
    copied: 'DoneCopy',
    copyFailed: 'CopyOops',
    collapseNode: 'HideNode',
    expandNode: 'ShowNode',
    copyButtonTitle: action => `Action: ${action}`,
  }
  try {
    await render(h(local.JsonTree, { data: { hello: 'world' }, label: 'Payload', copyable: true, labels }))
    const toggleBtn = env.container.querySelector('button[aria-expanded]')
    assert(toggleBtn)
    assert.equal(toggleBtn.textContent, 'HideNode Payload')
    assert(env.container.querySelector('pre'))
    await click(toggleBtn)
    assert.equal(toggleBtn.textContent, 'ShowNode Payload')
    assert.equal(env.container.querySelector('pre'), null)

    const copyBtn = [...env.container.querySelectorAll('button')].find(btn => btn.textContent === 'CopyPayload')
    assert(copyBtn)
    assert.equal(copyBtn.getAttribute('title'), 'Action: CopyPayload')
    await click(copyBtn)
    assert.equal(copyBtn.textContent, 'CopyOops')
  } finally {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: prevClipboard })
    document.execCommand = prevExecCommand
  }
})
