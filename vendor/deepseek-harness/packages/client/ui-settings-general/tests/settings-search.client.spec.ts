// @vitest-environment jsdom
/**
 * Settings navigation groups and search: sections land in their group with
 * unknown plugin pages under Features; the DOM index reads slot rows, control
 * blocks and heading blocks; matching ranks title hits first; a result in a
 * hidden tab reveals its tab before scrolling.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { groupSections } from '../src/client/settings-placement.ts'
import { indexSection, revealSetting, searchSettings } from '../src/client/settings-search.ts'
import { resolveStaticSearchEntries } from '../src/client/settings-search-catalog.ts'

function page(html: string): HTMLElement {
  const root = document.createElement('div')
  root.innerHTML = html
  document.body.append(root)
  return root
}

afterEach(() => { document.body.innerHTML = '' })

describe('settings search availability', () => {
  const search = (channel = false) => resolveStaticSearchEntries(
    new Set(['general', 'about']), (_, key) => key, channel,
  ).map(entry => [entry.sectionId, entry.title].join('/'))

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
  })

  it.each([
    ['Core version: {version}', 'Core version'],
    ['核心引擎版本：{version}', '核心引擎版本'],
    ['Version actuelle : {version}', 'Version actuelle'],
  ])('indexes the actual version separately from the label in %s', (template, title) => {
    const resolve = () => resolveStaticSearchEntries(new Set(['general']),
      (_, key) => key === 'general.currentVersion' ? template : undefined)
    vi.stubEnv('DSH_CLIENT_VERSION', undefined)
    expect(resolve()).toEqual([])
    vi.stubEnv('DSH_CLIENT_VERSION', '1.2.3-rc.4')
    expect(resolve()).toEqual([{ sectionId: 'general', title, desc: '1.2.3-rc.4' }])
  })

  it('only offers visible About controls and general preferences in a browser', () => {
    vi.stubGlobal('shell', undefined)
    const titles = search()
    expect(titles.filter(title => title.startsWith('about/'))).toEqual(['about/about.releases', 'about/about.harness'])
    expect(titles).toContain('general/language.title')
    for (const title of ['closeBehavior.title', 'autoStartDesktop.title', 'approvalPopup.title',
      'harnessRestart.title', 'desktop.channel.title', 'about.checkUpdate']) {
      expect(titles).not.toContain('general/' + title)
    }
  })

  it('matches the desktop bridge without reading user configuration or checking for updates', () => {
    const getConfig = vi.fn()
    const shell = { getConfig, saveConfig: vi.fn(), openDshHome: vi.fn(), checkUpdate: vi.fn() }
    vi.stubGlobal('shell', shell)
    const titles = search()
    expect(titles).toContain('about/about.credTitle')
    expect(titles).toContain('about/about.homeTitle')
    expect(titles).toContain('about/about.route')
    expect(titles).toContain('general/harnessRestart.title')
    expect(titles).not.toContain('general/desktop.channel.title')
    expect(titles.filter(title => title.endsWith('/about.checkUpdate'))).toEqual(['about/about.checkUpdate'])
    vi.stubGlobal('shell', { ...shell, updateCenter: {} })
    expect(search(true)).toContain('general/desktop.channel.title')
    expect(search(true)).not.toContain('about/about.route')
    expect(search(true)).toContain('about/about.checkUpdate')
    expect(getConfig).not.toHaveBeenCalled()
    expect(shell.checkUpdate).not.toHaveBeenCalled()
  })
})

describe('groupSections', () => {
  it('orders sections by group and places unknown pages under features', () => {
    const rows = [
      { id: 'about', order: 90 }, { id: 'antigravity', order: 50 }, { id: 'models', order: 10 },
      { id: 'deepseek-apis', order: 15 }, { id: 'general', order: 0 }, { id: 'conversation', order: 7 },
      { id: 'usage-stats', order: 25 }, { id: 'pet', order: 40 }, { id: 'features', order: 30 },
      { id: 'zeta', order: 45 }, { id: 'account', order: -10 }, { id: 'remote', order: 18 },
      { id: 'remote-connection', order: 25 }, { id: 'remote-workspace', order: 45 },
      { id: 'agent-presets', order: 20 }, { id: 'acp-agents', order: 12 }, { id: 'skills', order: 16 },
      { id: 'mcp', order: 17 }, { id: 'plugins', order: 21 }, { id: 'market', order: 22 },
      { id: 'appearance', order: 5 }, { id: 'interface', order: 6 },
    ]
    expect(groupSections(rows).map(group => [group.id, group.rows.map(row => row.id)])).toEqual([
      ['account', ['account', 'remote', 'remote-connection', 'remote-workspace']],
      ['general', ['general', 'appearance', 'interface', 'conversation', 'pet']],
      ['models', ['models', 'deepseek-apis', 'usage-stats']],
      ['agent', ['agent-presets', 'acp-agents', 'skills', 'mcp']],
      ['features', ['features', 'plugins', 'market', 'zeta', 'antigravity']],
      ['other', ['about']],
    ])
  })
})

describe('indexSection', () => {
  it('reads slot rows, control blocks and heading blocks without control text', () => {
    const root = page(`
      <div data-slot="settings.general.item">
        <div><div><div>Language</div><div>Choose the interface language</div></div><button>English</button></div>
        <div><div><div>Font size</div></div><div role="switch">On</div></div>
      </div>
      <section><h2>Wallpaper</h2><p>Choose an image</p><div><button>Choose image</button></div></section>
      <div><span>Remote</span><input value="x"></div>
      <div><span>100%</span><input value="1"></div>
      <div><div>Text size</div><div><span>14</span><button>+</button></div></div>
    `)
    expect(indexSection('general', root)).toEqual([
      { sectionId: 'general', title: 'Language', desc: 'Choose the interface language' },
      { sectionId: 'general', title: 'Font size', desc: '' },
      { sectionId: 'general', title: 'Wallpaper', desc: 'Choose an image' },
      { sectionId: 'general', title: 'Remote', desc: '' },
      { sectionId: 'general', title: 'Text size', desc: '14' },
    ])
  })
})

describe('searchSettings', () => {
  const entries = [
    { sectionId: 'general', title: 'Language', desc: 'Interface language' },
    { sectionId: 'appearance', title: 'Font size', desc: 'Text size of the app' },
    { sectionId: 'conversation', title: 'Custom instructions', desc: 'Added to every session' },
  ]
  const label = (id: string) => ({ general: 'General', appearance: 'Appearance', conversation: 'Sessions' })[id] ?? id

  it('ranks title matches before description and page matches', () => {
    expect(searchSettings(entries, 'size', label).map(hit => hit.title)).toEqual(['Font size'])
    expect(searchSettings(entries, 'language', label).map(hit => hit.title)).toEqual(['Language'])
    expect(searchSettings(entries, 'session', label).map(hit => [hit.title, hit.rank])).toEqual([['Custom instructions', 2]])
    expect(searchSettings(entries, 'appearance', label).map(hit => [hit.title, hit.rank])).toEqual([['Font size', 3]])
  })

  it('requires every term and ignores blank queries', () => {
    expect(searchSettings(entries, 'font app', label).map(hit => hit.title)).toEqual(['Font size'])
    expect(searchSettings(entries, 'font language', label)).toEqual([])
    expect(searchSettings(entries, '   ', label)).toEqual([])
  })
})

describe('revealSetting', () => {
  it('opens the hidden tab that holds the setting', () => {
    const root = page(`
      <button id="tab-a" role="tab">A</button><button id="tab-b" role="tab">B</button>
      <div role="tabpanel" aria-labelledby="tab-b" hidden>
        <div><div>Click sound</div><div role="switch">On</div></div>
      </div>
    `)
    const clicked = vi.fn()
    document.getElementById('tab-b')!.addEventListener('click', clicked)
    const block = revealSetting(root, 'Click sound')
    expect(block?.textContent).toContain('Click sound')
    expect(clicked).toHaveBeenCalledTimes(1)
    expect(revealSetting(root, 'Missing')).toBeNull()
  })
})

describe('resolveStaticSearchEntries', () => {
  it('resolves real rendered control keys only for registered sections with localized dictionaries', () => {
    const dicts: Record<string, Record<string, string>> = {
      'settings.theme': {
        'type.interface': '界面字体',
        'type.interfaceHint': '覆盖界面正文与控件字体。',
        'type.size': '文字大小',
        'cursorFx.title': '光标特效',
        'cursorFx.description': '在画布与工作区显示微光轨迹。',
      },
      git: {
        'settings.titlebarGit.title': '顶栏显示 Git 入口',
        'settings.titlebarGit.description': '在会话顶栏快速查看分支与提交状态。',
      },
      'visual-replies': {
        'settings.title': '视觉回复',
        'settings.description': '允许智能体生成交互式页面。',
      },
      settings: {
        'developerTools.title': '显示代码工作视图',
        'developerTools.description': '开启后可查看执行轨迹',
      },
    }
    const entries = resolveStaticSearchEntries(
      new Set(['appearance', 'interface', 'conversation']),
      (ns, key) => dicts[ns]?.[key],
    )
    expect(entries).toEqual([
      { sectionId: 'appearance', title: '界面字体', desc: '覆盖界面正文与控件字体。' },
      { sectionId: 'appearance', title: '文字大小', desc: '' },
      { sectionId: 'appearance', title: '光标特效', desc: '在画布与工作区显示微光轨迹。' },
      { sectionId: 'interface', title: '顶栏显示 Git 入口', desc: '在会话顶栏快速查看分支与提交状态。' },
      { sectionId: 'conversation', title: '视觉回复', desc: '允许智能体生成交互式页面。' },
    ])
    const label = (id: string) => ({ appearance: '外观', interface: '界面', conversation: '会话设置' })[id] ?? id
    expect(searchSettings(entries, '界面字体', label).map(hit => hit.title)).toEqual(['界面字体'])
    expect(searchSettings(entries, '视觉回复', label).map(hit => hit.sectionId)).toEqual(['conversation'])
  })
})
