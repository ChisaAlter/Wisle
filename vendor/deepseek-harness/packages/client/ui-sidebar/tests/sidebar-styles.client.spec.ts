/** Sidebar shell style contracts shared with its slot-owned controls. */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { transform } from 'lightningcss'
import { describe, expect, it } from 'vitest'

const css = readFileSync(fileURLToPath(new URL('../src/client/SidebarRoot.module.css', import.meta.url)), 'utf8')
const leadingCss = readFileSync(fileURLToPath(new URL('../src/client/HeaderLeadingControls.module.css', import.meta.url)), 'utf8')
const appFrameCss = readFileSync(fileURLToPath(new URL('../../ui-layout/src/client/AppFrame.module.css', import.meta.url)), 'utf8')

/**
 * Split a selector list at its top-level commas, keeping commas inside `:is()`, `:where()` and `:not()`.
 * @param list - selector list text.
 * @returns the trimmed complex selectors.
 */
function selectorsOf(list: string): string[] {
  const out: string[] = []
  let depth = 0
  let start = 0
  for (let index = 0; index < list.length; index++) {
    const char = list[index]
    if (char === '(') depth++
    else if (char === ')') depth--
    else if (char === ',' && depth === 0) {
      out.push(list.slice(start, index).trim())
      start = index + 1
    }
  }
  out.push(list.slice(start).trim())
  return out
}

/**
 * Declarations of one exact selector in a CSS source string, keyed by property.
 * @param selector - exact selector text.
 * @param source - stylesheet source (defaults to SidebarRoot.module.css).
 * @returns the normalized declarations, or undefined when absent.
 */
function declarations(selector: string, source: string = css): Map<string, string> | undefined {
  const withoutComments = source.replace(/\/\*[\s\S]*?\*\//g, ' ')
  for (const [, selectorList = '', body = ''] of withoutComments.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (!selectorsOf(selectorList).includes(selector)) continue
    const found = new Map<string, string>()
    for (const part of body.split(';')) {
      const colon = part.indexOf(':')
      if (colon === -1) continue
      found.set(part.slice(0, colon).trim(), part.slice(colon + 1).trim().replace(/\s+/g, ' '))
    }
    return found
  }
  return undefined
}

/** Every selector declared across SidebarRoot.module.css. */
function declaredSelectors(): string[] {
  const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, ' ')
  return [...withoutComments.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .flatMap(([, selectorList = '']) => selectorsOf(selectorList))
}

/** Declarations of the reduced-motion block, which disables every sidebar transition. */
function reducedMotion(): string {
  return css.match(/@media \(prefers-reduced-motion: reduce\) \{([\s\S]*)\n\}/u)?.[1] ?? ''
}

describe('SidebarRoot.module.css', () => {
  it('hides navigation only when Classic fullscreen covers the sidebar', () => {
    const sheet = transform({ filename: 'SidebarRoot.module.css', code: Buffer.from(css), cssModules: { pattern: '[local]' } }).code.toString()
    const { document, getComputedStyle } = new JSDOM(`<style>${sheet}</style><div data-dsh-frame><div class="root">
      <div data-dsh-sidebar-top-strip="true"></div><div class="scrollRegion"></div><div class="footArea"></div>
    </div></div>`).window
    const frame = document.querySelector('[data-dsh-frame]')!
    const hidden = () => [...frame.querySelectorAll('.root > div')].map(el => getComputedStyle(el).visibility === 'hidden')
    frame.setAttribute('data-rightbar-fullscreen', '')
    expect(hidden()).toEqual([false, true, true])
    document.documentElement.setAttribute('data-windows-titlebar', '')
    expect(hidden()).toEqual([false, false, false])
    document.documentElement.removeAttribute('data-windows-titlebar')
    for (const mode of ['data-phone', 'data-desktop-tabs']) {
      frame.setAttribute(mode, '')
      expect(hidden()).toEqual([false, false, false])
      frame.removeAttribute(mode)
    }
    frame.removeAttribute('data-rightbar-fullscreen')
    expect(hidden()).toEqual([false, false, false])
  })

  it('uses a compact expanded navigation gap without shrinking the collapsed rail spacing', () => {
    expect(declarations('.panelList')?.get('gap')).toBe('2px')
    expect(declarations('.collapsed .panelList')?.get('gap')).toBe('12px')
  })

  it('fits expanded navigation into 32px rows while retaining 36px rail controls', () => {
    const row = declarations('.panelRow')
    expect(row?.get('min-height')).toBe('32px')
    expect(row?.get('padding')).toBe('5px calc(var(--dsh-sidebar-row-padding) - var(--dsh-sidebar-paint-inset))')
    expect(row?.get('line-height')).toBe('22px')
    expect(row?.get('box-sizing')).toBe('border-box')
    expect(row?.get('border')).toBe('none')
    expect(declarations('.collapsed .panelRow')?.get('width')).toBe('36px')
    expect(declarations('.collapsed .panelRow')?.get('height')).toBe('36px')
    expect(declarations('.collapsed .panelRow')?.get('padding')).toBe('0')
  })

  it('owns a shared scrollport whose gaps scroll away', () => {
    const root = declarations('.root')
    const scrollport = declarations('.scrollArea')
    expect(root?.get('--dsh-sidebar-inline-padding')).toBe('8px')
    expect(root?.get('--dsh-sidebar-row-padding')).toBe('12px')
    expect(root?.get('--dsh-sidebar-label-gap')).toBe('6px')
    expect(root?.get('--dsh-sidebar-paint-inset')).toBe('3px')
    expect(root?.get('padding')).toBe('6px var(--dsh-sidebar-inline-padding)')
    expect(declarations('.scrollRegion')?.get('min-height')).toBe('0')
    expect(declarations('.root:not(.collapsed) .scrollRegion')?.get('container-type')).toBe('size')
    expect(declarations('.scrollRegion')?.get('container-type')).toBeUndefined()
    expect(scrollport?.get('display')).toBe('grid')
    expect(scrollport?.get('overflow-y')).toBe('auto')
    expect(scrollport?.get('overflow-x')).toBe('hidden')
    expect(scrollport?.get('grid-template-columns')).toBe('4px minmax(0, 1fr) calc(var(--dsh-sidebar-inline-padding) - 2px)')
    expect(scrollport?.get('grid-template-rows')).toBe('8px max-content 2px max-content')
    expect(declarations('.scrollRegion')?.get('margin-top')).toBe('4px')
    expect(declarations('.collapsed .scrollRegion')?.get('margin-top')).toBe('0')
    expect(scrollport?.get('margin-left')).toBe('-4px')
    expect(scrollport?.get('margin-right')).toBe('calc(2px - var(--dsh-sidebar-inline-padding))')
    expect(scrollport?.get('scroll-padding-block')).toBeUndefined()
    expect(declarations('.panelList')?.get('grid-row')).toBe('2')
    expect(declarations('.regionArea')?.get('grid-row')).toBe('4')
    expect(declarations('.regionArea')?.get('overflow')).toBeUndefined()
    expect(declarations('.regionArea')?.get('margin-right')).toBeUndefined()
    expect(declarations('.regionArea')?.get('flex')).toBeUndefined()
    expect(declarations('.collapsed .regionArea')?.get('flex')).toBe('1')
    expect(declarations('.collapsed .regionArea')?.get('margin-left')).toBeUndefined()
    expect(declarations('.collapsed .regionArea')?.get('margin-right')).toBeUndefined()
    expect(declarations('.collapsed .regionArea')?.get('padding-left')).toBeUndefined()
    expect(declarations('.scrollFade')?.get('height')).toBe('24px')
    expect(declarations('.scrollFade')?.get('background')).toBe(
      'linear-gradient(to bottom, transparent, var(--dsh-sidebar-rail-fill, var(--dsw-specific-sidebar-fill)))',
    )
    for (const attr of ['data-dsh-gradient', 'data-dsh-wallpaper', "data-dsh-backdrop='acrylic'", "data-dsh-backdrop='crystal'", 'data-dsh-transparent']) {
      expect(declarations(`:global(html[${attr}]) .scrollFade`)?.get('display')).toBe('none')
    }
    expect(declarations(':global([data-dsh-frame]:not([data-phone])) .scrollFade')?.get('display')).toBe('none')
    expect(declarations('.root')?.get('background')).toBe('transparent')
    expect(declaredSelectors().some(sel => sel.includes('[data-desktop-tabs-active]') && sel.includes('.scrollFade'))).toBe(false)
    expect(declaredSelectors().some(sel => sel.includes('[data-desktop-tabs-active]') && sel.includes('.unifiedSearchBox'))).toBe(false)
    expect(declaredSelectors().some(sel => sel.endsWith('.root[data-desktop-tabs-active]'))).toBe(false)
    expect(css).not.toContain('--dsh-shell-')
    expect(declarations('.collapsed .scrollArea')?.get('overflow')).toBe('visible')
    expect(declarations('.collapsed .scrollArea')?.get('margin')).toBe('0')
  })

  it('hides the expanded viewport scrollbar and publishes its scroll state to the section', () => {
    const expanded = declarations('.root:not(.collapsed) .scrollArea')
    expect(expanded?.get('container-type')).toBe('scroll-state')
    expect(expanded?.get('scrollbar-width')).toBe('none')
    expect(declarations('.root:not(.collapsed) .scrollArea::-webkit-scrollbar')?.get('display')).toBe('none')
  })

  it('keeps the reviewed expanded spacing separate from rail and caption controls', () => {
    expect(declarations('.logoRow')?.get('padding')).toBe('8px 0 8px 8px')
    expect(declarations('.logoRow')?.get('margin-bottom')).toBe('0')
    expect(declarations('.newSessionRow')?.get('margin')).toBe('0 calc(var(--dsh-sidebar-paint-inset) + 1px) 6px')
    expect(declarations('.newSession')?.get('margin')).toBe('0')
    expect(declarations('.newSessionContent')?.get('justify-content')).toBe('center')
    expect(declarations(":global(html[data-platform='darwin']:not([data-fullscreen])) .root:not(.collapsed) > .topStrip > .toggle")?.get('transform')).toBe('translateX(4px)')
    expect(css).not.toContain(':not(.fading)')
    expect(declarations(':global([data-windows-titlebar]) .root:not(.collapsed) .newSessionRow')?.get('margin-top')).toBe('6px')
    expect(declarations(':global([data-windows-titlebar]) .root:not(.collapsed) .newSessionRow')?.has('margin-left')).toBe(false)
    expect(declarations('.root[data-desktop-tabs-active]:not(.collapsed) > .newSessionRow:first-child')?.get('margin-top')).toBe('4px')
    expect(declarations(":global(html:not([data-windows-titlebar])) .root:not(.collapsed) > [data-dsh-sidebar-top-strip='true'] + .newSessionRow")?.get('margin-top')).toBe('4px')
    expect(declarations('.topStrip')?.get('height')).toBe('52px')
    expect(declarations('.root.collapsed')?.get('padding')).toBe('18px 10px 6px')
  })

  it('fades macOS control colors and the scroll fade between windowed and fullscreen materials', () => {
    const darwin = ":global([data-platform='darwin'])"
    const windowed = ":global([data-platform='darwin']:not([data-fullscreen]))"
    const root = ":where(.root:not([role='dialog']))"
    expect(declarations(`${windowed} ${root} .newSession`)?.get('background')).toBe('var(--dsw-specific-sidebar-glass-fill)')
    expect(declarations(`${windowed} ${root}.collapsed .newSession`)?.get('background')).toBe('var(--dsw-specific-sidebar-glass-collapsed-fill)')
    expect(declarations(`${darwin} ${root} .newSession`)?.get('transition')).toBe(
      'background-color var(--ds-transition-duration) var(--ds-ease-in-out)',
    )
    expect(declarations(`${darwin} .scrollFade`)?.get('transition')).toBe(
      'opacity var(--ds-transition-duration) var(--ds-ease-in-out)',
    )
    expect(declarations(`${darwin} .scrollFade`)?.get('opacity')).toBe('1')
    expect(declarations(`${windowed} .scrollFade`)?.get('opacity')).toBe('0')
    expect(declarations(`${windowed} .scrollFade`)?.has('display')).toBe(false)
    expect(declarations('.collapsed .scrollFade')?.get('display')).toBe('none')
    expect(reducedMotion()).toContain(`${darwin} ${root} .newSession`)
    expect(reducedMotion()).toContain(`${darwin} .scrollFade`)
    expect(reducedMotion()).toContain('transition: none;')
  })

  it('moves the upper controls while the settings seat only fades', () => {
    const animation = 'rail-in 150ms var(--ds-ease-in-out) backwards'
    for (const selector of ['.railIn .iconButton', '.railIn .tabList', '.railIn .regionArea']) {
      expect(declarations(selector)?.get('animation')).toBe(animation)
    }
    expect(declarations('.railIn .footArea')?.get('animation')).toBe(
      'rail-fade-in 150ms var(--ds-ease-in-out) backwards',
    )
    expect(css).toMatch(
      /@keyframes rail-in\s*\{\s*from\s*\{\s*opacity: 0;\s*}\s*}/,
    )
    expect(css).toMatch(/@keyframes rail-fade-in\s*\{\s*from\s*\{\s*opacity: 0;\s*}\s*}/)
  })

  it('animates the session action outputs through HOC outlets but not their contents, except where motion is disabled', () => {
    const sheet = transform({ filename: 'SidebarRoot.module.css', code: Buffer.from(css), cssModules: { pattern: '[local]' } }).code.toString()
    const slot = 'sidebar.session.action'
    const row = (content: string) => `<div class="newSessionRow"><div data-slot="${slot}" style="display:contents">${content}</div></div>`
    const outlet = (content: string) => `<div data-slot-children="${slot}" style="display:contents">${content}</div>`
    const owner = `<button class="newSession"><span class="newSessionLabelMask"><span class="newSessionContent"><svg></svg></span></span>
      <span class="newSessionShortcut"></span></button>`
    const trigger = '<button class="import"><svg></svg></button><span class="tooltip" role="tooltip">Import</span>'
    const link = '<a class="link" href="/"><span>Action</span></a>'
    const nested = outlet(outlet(owner) + trigger) + link
    const wrapped = `<div class="customControl">${outlet(nested)}<label><input type="checkbox">Filter</label></div>`
    const { document, getComputedStyle } = new JSDOM(`<style>${sheet}</style><div class="railIn" style="--ds-ease-in-out:ease-in-out">
      ${row(owner)}${row(outlet(owner))}${row(outlet(owner) + trigger)}${row(nested)}${row(wrapped)}</div>`).window
    const animated = () => [...document.querySelectorAll('.newSessionRow')].map(el => [el, ...el.querySelectorAll('*')]
      .filter(child => getComputedStyle(child).animation.includes('rail-in')).map(child => child.getAttribute('class')))

    expect(animated()).toEqual([
      ['newSession'], ['newSession'], ['newSession', 'import', 'tooltip'], ['newSession', 'import', 'tooltip', 'link'], ['customControl'],
    ])
    document.documentElement.setAttribute('data-windows-titlebar', '')
    const [plain, ...layered] = animated()
    expect(layered).toEqual([plain, [...plain!, 'import', 'tooltip'], [...plain!, 'import', 'tooltip', 'link'], ['customControl']])
    document.documentElement.removeAttribute('data-windows-titlebar')
    // jsdom has no reduced-motion preference; enable that media block in the same stylesheet cascade.
    document.querySelector('style')!.textContent = sheet.replace('@media (prefers-reduced-motion: reduce)', '@media all')
    expect(animated()).toEqual([[], [], [], [], []])
  })

  it('gives shell rail controls the same base anchor for their shared translation', () => {
    expect(declarations('.collapsed .logoRow')?.get('justify-content')).toBe('flex-start')
    expect(declarations('.collapsed .newSessionRow')?.get('align-items')).toBe('flex-start')
    // The button sits in the session-action slot's children outlet, so the rule names `:scope` to reach `.collapsed`.
    expect(declarations('.collapsed :where(:scope, *) .newSession')?.get('width')).toBe('36px')
  })

  it('fills the expanded region switch with equal-width tabs without changing the rail', () => {
    expect(declarations('.tab')?.get('flex')).toBe('1 1 0')
    expect(declarations('.tab')?.get('min-width')).toBe('0')
    expect(declarations('.collapsed .tab')?.get('flex')).toBe('none')
    expect(declarations('.collapsed .tab')?.get('width')).toBe('36px')
  })

  it('shrinks the wordmark hole so the logo-row gap stays in the caption band', () => {
    const row = declarations('.logoRow')
    expect(row?.get('justify-content')).toBe('space-between')
    const brand = declarations('.brand')
    expect(brand?.get('flex')).toBe('none')
    expect(brand?.get('width')).toBe('max-content')
    expect(brand?.get('-webkit-app-region')).toBe('no-drag')
    expect(declarations('.iconButton')?.get('-webkit-app-region')).toBe('no-drag')
  })

  it('keeps full-size brand artwork with a compact mark-to-name gap', () => {
    expect(declarations('.brandIdentity')?.get('gap')).toBe('5px')
    expect(declarations('.brandIdentity')?.get('height')).toBe('24px')
    expect(declarations('.brandName')?.get('height')).toBe('24px')
    expect(declarations('.brandName')?.get('line-height')).toBe('24px')
    expect(declarations('.brandName')?.get('font-size')).toBe('18px')
    expect(declarations('.fallbackBrandName')?.get('font-size')).toBe('17px')
    expect(declarations('.fallbackBrandName')?.get('white-space')).toBe('nowrap')
  })

  it('collapses empty additive section wrappers and supports reordering workspaces first', () => {
    expect(declarations('.sectionsBefore:empty')?.get('display')).toBe('none')
    expect(declarations('.sectionsAfter:empty')?.get('display')).toBe('none')
    expect(declarations('.sectionsBefore')?.get('order')).toBe('0')
    expect(declarations('.workspacesSlot')?.get('order')).toBe('1')
    expect(declarations('.sectionsAfter')?.get('order')).toBe('2')
    expect(declarations(":global(html[data-sidebar-projects-first='true']) .regionArea > .workspacesSlot")?.get('order')).toBe('-1')
  })

  it('lays panel trailing content out after the title like a Session row, reserving no room without content', () => {
    const trailing = declarations('.panelTrailing')
    expect(trailing?.get('flex')).toBe('none')
    expect(trailing?.get('margin-left')).toBe('auto')
    expect(trailing?.has('position')).toBe(false)
    expect(declarations('.panelEntryWide .panelRow')?.get('padding-right')).toBe('38px')
    expect(css).not.toMatch(/\.panelTrailing:(?:not\()?:?empty/)
    expect(css).not.toMatch(/\.panelRow\s*\{[^}]*padding-right:\s*72px/)
  })

  it('rests panel trailing content in the unpin action\'s place where the pointer hovers, and swaps the two on hover or keyboard focus', () => {
    const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, ' ')
    // The block that also reveals the unpin action on hover.
    const hover = /@media \(hover: hover\) \{((?:[^{}]*\{[^{}]*\})*[^{}]*\.panelUnpin \{ opacity: 0; \}(?:[^{}]*\{[^{}]*\})*)\s*\}/.exec(withoutComments)?.[1] ?? ''
    const rule = (selector: string): string => new RegExp(`${selector.replace(/[.()[\]:]/g, '\\$&')}\\s*\\{([^{}]*)\\}`).exec(hover)?.[1]?.replace(/\s+/g, ' ').trim() ?? ''
    // 7px to the unpin glyph's trailing edge and 31px of content box fill the 38px a row keeps for the action elsewhere.
    expect(rule('.panelEntryWide .panelRow')).toBe('padding-right: 7px;')
    expect(rule('.panelEntryWide .panelTrailing')).toBe('justify-content: flex-end; min-width: 31px;')
    // Only a row that has the action hides its content, on hover and on keyboard focus alike.
    expect(hover.replace(/\s+/g, ' ')).toContain(
      '.panelEntry:has(.panelUnpin):hover .panelTrailing, .panelEntry:has(.panelUnpin):has(:focus-visible) .panelTrailing { opacity: 0; }',
    )
    // Outside that block, where the action always shows, the content stays before the 38px.
    expect(withoutComments.replace(hover, '')).not.toMatch(/\.panelTrailing[^{}]*\{[^{}]*(?:opacity|min-width)/)
  })

  it('pins panel trailing content over the collapsed rail icon\'s top trailing corner', () => {
    const collapsed = declarations('.collapsed .panelTrailing')
    expect(collapsed?.get('position')).toBe('absolute')
    expect(collapsed?.get('right')).toBe('5px')
    expect(collapsed?.get('top')).toBe('5px')
  })

  it('restores soft white inner rim, hairline stroke, and scoped optical backdrop on expanded New Session', () => {
    const button = declarations('.newSession')
    expect(button?.get('border')).toBe('0')
    expect(button?.get('--dsw-elevation-stroke-color')).toBe('var(--dsw-alias-border-l1)')
    expect(button?.get('border-radius')).toBe('var(--dsw-radius-md)')
    expect(button?.get('corner-shape')).toBe('round')
    expect(button?.get('background')).toBe('var(--dsw-specific-input-major)')
    expect(button?.get('box-shadow')).toBe('inset 0 0 12px 1px rgba(255, 255, 255, 0.25), var(--dsw-elevation-stroke)')
    expect(button?.get('-webkit-app-region')).toBe('no-drag')
    expect(button?.has('backdrop-filter')).toBe(false)
    expect(button?.has('opacity')).toBe(false)

    const backdrop = declarations('.newSession::before')
    expect(backdrop?.get('content')).toBe("''")
    expect(backdrop?.get('position')).toBe('absolute')
    expect(backdrop?.get('inset')).toBe('0')
    expect(backdrop?.get('z-index')).toBe('0')
    expect(backdrop?.get('border-radius')).toBe('inherit')
    expect(backdrop?.get('corner-shape')).toBe('inherit')
    expect(backdrop?.get('backdrop-filter')).toBe('var(--dsh-composer-backdrop-filter, none)')
    expect(backdrop?.get('pointer-events')).toBe('none')

    for (const foreground of ['.newSessionLabelMask', '.newSessionShortcut']) {
      expect(declarations(foreground)?.get('position'), foreground).toBe('relative')
      expect(declarations(foreground)?.get('z-index'), foreground).toBe('1')
    }
  })

  it('layers translucent hover/active washes on the backdrop pseudo-element and resets the glass card when collapsed or in Codex skin', () => {
    expect(declarations('.newSession:hover')?.get('--dsw-elevation-stroke-color')).toBe('var(--dsw-alias-border-l2)')
    expect(declarations('.newSession:hover::before')?.get('background')).toBe('var(--dsw-alias-interactive-bg-hover)')
    expect(declarations('.newSession:active')?.get('--dsw-elevation-stroke-color')).toBe('var(--dsw-alias-border-l2)')
    expect(declarations('.newSession:active::before')?.get('background')).toBe('var(--dsw-alias-interactive-bg-active)')
    expect(css.indexOf('.newSession:hover::before')).toBeLessThan(css.indexOf('.newSession:active::before'))
    expect(declarations('.newSession:focus-visible')?.get('outline')).toBe(
      'var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary))',
    )

    const collapsed = declarations('.collapsed :where(:scope, *) .newSession')
    expect(collapsed?.get('border')).toBe('0')
    expect(collapsed?.get('background')).toBe('transparent')
    expect(collapsed?.get('box-shadow')).toBe('none')
    expect(declarations('.collapsed .newSession::before')?.get('display')).toBe('none')
    expect(declarations('.collapsed :where(:scope, *) .newSession:hover')?.get('background-color')).toBe('var(--dsw-alias-interactive-bg-hover)')
    expect(declarations('.collapsed .newSession:active')?.get('background-color')).toBe('var(--dsw-alias-interactive-bg-active)')

    expect(declarations(":global(html[data-dsh-skin='codex']) .newSession")?.get('box-shadow')).toBe('none')
    expect(declarations(":global(html[data-dsh-skin='codex']) .newSession::before")?.get('display')).toBe('none')

    const claudeRest = ":global(html[data-dsh-skin='claude']) .root:not(.collapsed) .newSession"
    const claudeHover = `${claudeRest}:hover`
    const claudeActive = `${claudeRest}:active`
    expect(declarations(claudeRest)?.get('background')).toBe('var(--dsw-specific-input-major)')
    expect(declarations(claudeRest)?.get('box-shadow')).toBe('var(--dsw-elevation-stroke)')
    expect(declarations(claudeRest)?.get('box-shadow')).not.toContain('rgba(255, 255, 255')
    expect(declarations(":global(html[data-dsh-skin='claude']) .newSession::before")?.get('display')).toBe('none')
    expect(declarations(claudeHover)?.get('background')).toBe(
      'color-mix(in srgb, var(--dsw-specific-input-major), var(--dsw-alias-label-primary) 5%)',
    )
    expect(declarations(claudeActive)?.get('background')).toBe(
      'color-mix(in srgb, var(--dsw-specific-input-major), var(--dsw-alias-label-primary) 8%)',
    )
    expect(css.indexOf(claudeHover)).toBeLessThan(css.indexOf(claudeActive))
  })

  it('aligns classic top strip and topActions to SSOT desktopTopbar height and HeaderLeadingControls geometry', () => {
    const strip = declarations(".logoRow[data-dsh-sidebar-top-strip='true']")
    expect(strip?.get('height')).toBe('var(--dsh-desktop-topbar-height, 40px)')
    expect(strip?.get('min-height')).toBe('var(--dsh-desktop-topbar-height, 40px)')
    expect(strip?.get('padding')).toBe('0 0 0 2px')
    expect(strip?.get('justify-content')).toBe('flex-end')

    const frameRingComp = declarations(":global(html:not([data-window-maximized]):not([data-fullscreen]):not([data-native-window-frame])) .logoRow[data-dsh-sidebar-top-strip='true']")
    expect(frameRingComp?.get('padding-top')).toBe('1px')

    const topGap = declarations('.topActions')?.get('gap')
    const leadingGap = declarations('.desktopPair', leadingCss)?.get('gap')
    expect(topGap).toBe('var(--dsh-sidebar-top-control-gap, 6px)')
    expect(leadingGap).toBe(topGap)

    const topBtn = declarations('.topActions .iconButton')
    const leadingBtn = declarations('.desktopPair .iconButton', leadingCss)
    expect(topBtn?.get('width')).toBe('var(--dsh-sidebar-top-control-size, 28px)')
    expect(topBtn?.get('height')).toBe('var(--dsh-sidebar-top-control-size, 28px)')
    expect(topBtn?.get('border')).toBe('0.5px solid transparent')
    expect(leadingBtn?.get('width')).toBe(topBtn?.get('width'))
    expect(leadingBtn?.get('height')).toBe(topBtn?.get('height'))
    expect(leadingBtn?.get('border')).toBe(topBtn?.get('border'))

    const dock = declarations(".root:not(.collapsed) .footArea[data-dsh-sidebar-dock='true']")
    expect(dock?.get('padding')).toBe('0 0 0 4px')

    const topStripBrand = declarations('.topStripBrand')
    const topbarBrand = declarations('.topbarBrand', appFrameCss)
    for (const prop of [
      'margin-right',
      'padding',
      'font-family',
      'font-size',
      'font-weight',
      'line-height',
      'letter-spacing',
      'color',
      'pointer-events',
    ]) {
      expect(topStripBrand?.get(prop), `topStripBrand.${prop}`).toBe(topbarBrand?.get(prop))
    }
    expect(topStripBrand?.get('margin-right')).toBe('auto')
    expect(topStripBrand?.get('pointer-events')).toBe('none')
    expect(topStripBrand?.get('font-family')).toBe('var(--dsw-font-family-brand)')
  })

  it('uses margin-inline with flat shadow-free panel entries and restrained neutral elevation on unified search focus', () => {
    const entry = declarations('.panelEntry')
    expect(entry?.get('margin-inline')).toBe('var(--dsh-sidebar-paint-inset)')
    expect(entry?.get('border-inline')).toBeUndefined()
    expect(entry?.get('background-clip')).toBeUndefined()
    expect(entry?.get('box-shadow')).toBeUndefined()
    expect(entry?.get('transition')).not.toContain('box-shadow')
    const entryActive = declarations('.panelEntryActive')
    expect(entryActive?.get('z-index')).toBeUndefined()
    expect(entryActive?.get('background-color')).toBe('var(--dsh-sidebar-row-selected-bg, var(--dsw-alias-interactive-bg-hover))')
    expect(entryActive?.get('box-shadow')).toBe('none')
    expect(declarations('.collapsed .panelEntry')?.get('margin-inline')).toBe('0')

    const row = declarations('.panelRow')
    expect(row?.get('margin-inline')).toBe('var(--dsh-sidebar-paint-inset)')
    expect(row?.get('border-inline')).toBeUndefined()
    expect(row?.get('background-clip')).toBeUndefined()
    expect(declarations('.panelEntryWide .panelRow')?.get('margin-inline')).toBe('0')
    expect(declarations('.collapsed .panelRow')?.get('margin-inline')).toBe('0')

    expect(declarations('.unifiedSearchWrap')?.get('padding')).toBe('4px 0 8px')
    expect(declarations('.unifiedSearchBox')?.get('box-shadow')).toBe('var(--search-box-shadow)')
    const searchFocus = declarations('.unifiedSearchBox:focus-within')
    expect(searchFocus?.get('border-color')).toContain('--dsh-input-border-hover')
    expect(searchFocus?.get('border-color')).not.toContain('--dsw-focus-ring-color')
    expect(searchFocus?.get('box-shadow')).toBeUndefined()
    expect(searchFocus?.get('--search-box-shadow')).not.toContain('0 0 0 3px')
    expect(searchFocus?.get('--search-box-shadow')).not.toContain('--dsw-focus-ring-color')
  })

  it('keeps sidebar dock popup triggers stationary on active press', () => {
    expect(declarations('.dockBtn[aria-haspopup]')?.get('transition')).not.toContain('transform')
    expect(declarations('.dockBtn[aria-haspopup]:active')?.get('transform')).toBe('none')
  })
})
