import { h } from '../ui/dom.js';
export { infoTipNode } from '../ui/info-tip.js';

export function noticeNode(text) {
  const notice = document.createElement('p');
  notice.className = 'notice';
  notice.textContent = text;
  return notice;
}

function paneTitleNode(text) {
  const node = document.createElement('h3');
  node.className = 'pane-title';
  node.textContent = text;
  return node;
}

/**
 * Settings section: a small header (title + optional description) above its
 * controls. Every pane composes from these so the vertical rhythm is one
 * rule (24px between sections, 8px inside) instead of every element getting
 * the same gap regardless of what it is. A Node description (for example an
 * InfoTip trigger) sits inline beside the section title; string descriptions
 * keep their dedicated caption line.
 * @param {string} [title]
 * @param {string | Node | null} [desc]
 * @param {...Node} children
 */
export function sectionNode(title, desc, ...children) {
  const section = document.createElement('section');
  section.className = 'set-section';
  const nodeDesc = desc && typeof desc === 'object' ? /** @type {Node} */ (desc) : null;
  if (title || desc) {
    const head = document.createElement('div');
    head.className = 'set-section-head';
    if (title) {
      const heading = document.createElement('h3');
      heading.className = 'set-section-title';
      if (nodeDesc) {
        heading.textContent = '';
        const row = document.createElement('span');
        row.className = 'set-section-title-row';
        const text = document.createElement('span');
        text.className = 'set-section-title-text';
        text.textContent = title;
        row.append(text, nodeDesc);
        heading.append(row);
      } else {
        heading.textContent = title;
      }
      head.append(heading);
    } else if (nodeDesc) {
      head.append(nodeDesc);
    }
    if (typeof desc === 'string') head.append(descNode(desc, 'set-section-desc'));
    section.append(head);
  }
  for (const child of children) {
    if (child) section.append(child);
  }
  return section;
}

/** Right-aligned read-only value for a hair row. */
export function valueNode(text) {
  const node = document.createElement('span');
  node.className = 'hair-value';
  node.textContent = text;
  node.title = text;
  return node;
}

/** Grouped card holding rows (hair rows, list items, inputs). */
export function groupNode(...children) {
  const group = document.createElement('div');
  group.className = 'group';
  for (const child of children) {
    if (child) group.append(child);
  }
  return group;
}

export function descNode(text, cls = 'row-desc') {
  const node = document.createElement('p');
  node.className = cls;
  node.textContent = text;
  return node;
}

/**
 * @param {string} text
 * @param {string} [cls]
 */
export function statusNode(text, cls = 'row-desc') {
  const node = document.createElement('p');
  node.className = cls;
  node.setAttribute('role', 'status');
  node.textContent = text;
  return node;
}

/**
 * @param {string} text
 * @param {string} [cls]
 */
export function errorNode(text, cls = 'row-desc ext-error') {
  const node = document.createElement('p');
  node.className = cls;
  node.setAttribute('role', 'alert');
  node.textContent = text;
  return node;
}

/**
 * @param {string} className
 * @param {string} label
 * @param {EventListener | null} onClick
 * @param {{type?: 'button' | 'submit', disabled?: boolean}} [options]
 */
function actionButton(className, label, onClick, { type = 'button', disabled = false } = {}) {
  const button = document.createElement('button');
  button.type = type;
  button.className = className;
  button.disabled = disabled;
  button.textContent = label;
  if (onClick) button.addEventListener('click', onClick);
  return button;
}

export function ghostButton(label, onClick, options = {}) {
  return actionButton('ghost-btn', label, onClick, options);
}

export function primaryButton(label, onClick, options = {}) {
  return actionButton('primary-btn', label, onClick, options);
}

let fieldIdSeq = 0;

function nextFieldId(prefix = 'wisle-field') {
  fieldIdSeq += 1;
  return `${prefix}-${fieldIdSeq}`;
}

/**
 * @typedef {{
 *   label?: string,
 *   id?: string,
 *   type?: string,
 *   autocomplete?: AutoFill,
 *   className?: string,
 *   disabled?: boolean,
 * }} FieldInputOptions
 */

/**
 * @param {string} value
 * @param {string} placeholder
 * @param {(value: string) => void} onInput
 * @param {string | FieldInputOptions} [options]
 */
export function fieldInput(value, placeholder, onInput, options = {}) {
  /** @type {FieldInputOptions} */
  const opts = typeof options === 'string' ? { label: options } : (options || {});
  const input = document.createElement('input');
  input.className = opts.className || 'paste';
  input.type = opts.type || 'text';
  if (opts.id) input.id = opts.id;
  if (opts.autocomplete) input.autocomplete = opts.autocomplete;
  input.value = value;
  input.placeholder = placeholder;
  if (opts.disabled) input.disabled = true;
  const accessibleLabel = String(opts.label || (opts.id ? '' : placeholder) || '').trim();
  if (accessibleLabel) input.setAttribute('aria-label', accessibleLabel);
  input.addEventListener('input', () => onInput(input.value));
  return input;
}

/**
 * @param {{
 *   label: string,
 *   value?: string,
 *   placeholder?: string,
 *   onInput: (value: string) => void,
 *   type?: string,
 *   id?: string,
 *   autocomplete?: AutoFill,
 *   inputClass?: string,
 *   labelClass?: string,
 *   disabled?: boolean,
 * }} config
 */
export function labeledFieldNode({
  label,
  value = '',
  placeholder = '',
  onInput,
  type = 'text',
  id,
  autocomplete,
  inputClass = 'paste',
  labelClass = 'field-label',
  disabled = false,
}) {
  const fieldId = id || nextFieldId();
  const labelEl = document.createElement('label');
  labelEl.className = labelClass;
  labelEl.htmlFor = fieldId;
  labelEl.textContent = label;
  const input = fieldInput(value, placeholder, onInput, {
    id: fieldId,
    type,
    autocomplete,
    className: inputClass,
    disabled,
  });
  return { label: labelEl, input, nodes: [labelEl, input] };
}

/**
 * @param {{
 *   tabs: Array<{ id: string, label: string, idAttr?: string, controls?: string, focusKey?: string }>,
 *   activeId: string,
 *   label?: string,
 *   className?: string,
 *   tabClassName?: string,
 *   onSelect: (id: string) => void,
 * }} config
 */
export function tabListNode({
  tabs,
  activeId,
  label,
  className = 'ws-tabs',
  tabClassName = 'ws-tab',
  onSelect,
}) {
  const list = document.createElement('div');
  list.className = className;
  list.setAttribute('role', 'tablist');
  if (label) list.setAttribute('aria-label', label);
  const buttons = tabs.map((tab) => {
    const selected = tab.id === activeId;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = tabClassName;
    button.setAttribute('role', 'tab');
    button.setAttribute('aria-selected', String(selected));
    button.tabIndex = selected ? 0 : -1;
    if (tab.idAttr) button.id = tab.idAttr;
    if (tab.controls) button.setAttribute('aria-controls', tab.controls);
    if (tab.focusKey) button.dataset.focusKey = tab.focusKey;
    button.textContent = tab.label;
    button.addEventListener('click', () => onSelect(tab.id));
    list.append(button);
    return button;
  });
  list.addEventListener('keydown', (event) => {
    if (!buttons.length) return;
    const currentIndex = buttons.indexOf(/** @type {HTMLButtonElement} */ (event.target));
    if (currentIndex === -1) return;
    let nextIndex = -1;
    if (event.key === 'ArrowRight') nextIndex = (currentIndex + 1) % buttons.length;
    else if (event.key === 'ArrowLeft') nextIndex = (currentIndex - 1 + buttons.length) % buttons.length;
    else if (event.key === 'Home') nextIndex = 0;
    else if (event.key === 'End') nextIndex = buttons.length - 1;
    else return;
    event.preventDefault();
    const nextTab = tabs[nextIndex];
    onSelect(nextTab.id);
    const nextEl = nextTab.idAttr ? document.getElementById(nextTab.idAttr) : buttons[nextIndex];
    nextEl?.focus();
  });
  return list;
}

/**
 * One settings hairline row. A Node description (for example an InfoTip
 * trigger) sits inline beside the title instead of adding a caption line.
 * @param {string} title
 * @param {string | Node | null} [desc]
 * @param {Node | null} [trailing]
 */
export function hairRow(title, desc, trailing) {
  const row = document.createElement('div');
  row.className = 'hair';
  const grow = document.createElement('div');
  grow.className = 'grow';
  const nodeDesc = desc && typeof desc === 'object' ? /** @type {Node} */ (desc) : null;
  if (nodeDesc) {
    const titleRow = document.createElement('div');
    titleRow.className = 'hair-title hair-title-row';
    const titleText = document.createElement('span');
    titleText.className = 'hair-title-text';
    titleText.textContent = title;
    titleRow.append(titleText, nodeDesc);
    grow.append(titleRow);
  } else {
    const titleNode = document.createElement('div');
    titleNode.className = 'hair-title';
    titleNode.textContent = title;
    grow.append(titleNode);
    if (typeof desc === 'string' && desc) grow.append(descNode(desc));
  }
  row.append(grow);
  if (trailing) row.append(trailing);
  return row;
}

export function switchNode(on, onToggle) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'switch';
  button.setAttribute('role', 'switch');
  button.setAttribute('aria-checked', String(on));
  button.addEventListener('click', onToggle);
  return button;
}

export function folderIcon() {
  return h('svg', { width: '16', height: '16', viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
    h('path', { d: 'M2 4.5A1.5 1.5 0 0 1 3.5 3h3.1a1 1 0 0 1 .7.3l1 1a1 1 0 0 0 .7.3h3.5A1.5 1.5 0 0 1 14 6.1v5.4a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 11.5v-7Z', stroke: 'currentColor', 'stroke-width': '1.5', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }));
}

export function drillChevron() {
  return h('svg', { class: 'chev', width: '16', height: '16', viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
    h('path', { d: 'm6 3.5 4.5 4.5L6 12.5', stroke: 'currentColor', 'stroke-width': '1.5', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }));
}

/** Canonical 24x24 1.5px-stroke origin glyphs matching execution-icons.mjs & prototype Piece 03. */
const ORIGIN_ICON_PATHS = {
  cloud: 'M6.65 18.75h11.3a4.2 4.2 0 0 0 .04-8.4 6.05 6.05 0 0 0-11.86-1.23 4.83 4.83 0 0 0 .52 9.63Z',
  laptop: 'M20 16V7a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v9m16 0H4m16 0 1.28 2.55a1 1 0 0 1-.9 1.45H3.62a1 1 0 0 1-.9-1.45L4 16',
  smallLaptop: 'M4.2 16.4V6.6A1.6 1.6 0 0 1 5.8 5h12.4a1.6 1.6 0 0 1 1.6 1.6v9.8L22 19H2zM4.2 16.4h15.6',
  peer: 'M4 5h11a1.5 1.5 0 0 1 1.5 1.5v6A1.5 1.5 0 0 1 15 14H4a1.5 1.5 0 0 1-1.5-1.5v-6A1.5 1.5 0 0 1 4 5Zm9 6h7a1.5 1.5 0 0 1 1.5 1.5v6A1.5 1.5 0 0 1 20 20h-7a1.5 1.5 0 0 1-1.5-1.5v-6A1.5 1.5 0 0 1 13 11ZM2.5 17h7',
  globe: 'M12 2.5a9.5 9.5 0 1 0 0 19 9.5 9.5 0 0 0 0-19Zm0 0c2.6 2.5 4 5.9 4 9.5s-1.4 7-4 9.5m0-19c-2.6 2.5-4 5.9-4 9.5s1.4 7 4 9.5M3 12h18',
};

/**
 * Render a canonical 1.5px-stroke origin SVG icon (`cloud` | `laptop` | `peer` | `globe`).
 * Uses `non-scaling-stroke` for micro (`<= 14px`) badges so strokes stay crisp at 1.5px.
 * @param {'cloud' | 'laptop' | 'peer' | 'globe'} kind
 * @param {number} [size]
 * @returns {SVGElement}
 */
export function originIconNode(kind, size = 14) {
  const pathKey = kind === 'laptop' && size < 14 ? 'smallLaptop' : (kind in ORIGIN_ICON_PATHS ? kind : 'cloud');
  /** @type {Record<string, string>} */
  const pathAttrs = { d: ORIGIN_ICON_PATHS[pathKey] };
  if (size <= 14) pathAttrs['vector-effect'] = 'non-scaling-stroke';
  return h(
    'svg',
    {
      class: `origin-icon origin-icon--${kind}`,
      width: String(size),
      height: String(size),
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '1.5',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      'aria-hidden': 'true',
    },
    h('path', pathAttrs),
  );
}

/**
 * Render a restrained Cloud / Device provenance pill (`云端` or `云端 · <设备名>`)
 * with a canonical 1.5px-stroke origin glyph (`cloud` / `peer` / `globe`).
 * Splits duplicate-hostname suffixes (`· xxxx`) into a non-shrinking trailing span
 * while placing `text-overflow: ellipsis` on the inner block main span so suffixes
 * stay legible on narrow screens.
 * @param {import('../host/peer-provenance.js').CloudSourceBadge | null | undefined} badge
 * @param {{ externalCloud?: boolean }} [opts]
 * @returns {HTMLSpanElement | null}
 */
export function sourceBadgeNode(badge, { externalCloud = false } = {}) {
  if (!badge) return null;
  const elBadge = document.createElement('span');
  elBadge.className = 'source-badge';
  const visualKind = badge.kind === 'live-peer' ? 'live-peer' : (externalCloud ? 'external-cloud' : 'cloud-sandbox');
  elBadge.dataset.sourceKind = visualKind;
  elBadge.title = badge.tooltip || badge.label;
  const glyphKind = badge.kind === 'live-peer' ? 'peer' : (externalCloud ? 'globe' : 'cloud');
  const iconWrap = document.createElement('span');
  iconWrap.className = 'source-badge-icon';
  iconWrap.setAttribute('aria-hidden', 'true');
  iconWrap.append(originIconNode(glyphKind, 12));
  const main = document.createElement('span');
  main.className = 'source-badge-main';
  main.textContent = badge.prefixLabel || badge.label;
  elBadge.append(iconWrap, main);
  if (badge.suffixLabel) {
    const suffix = document.createElement('span');
    suffix.className = 'source-badge-suffix';
    suffix.textContent = ` · ${badge.suffixLabel}`;
    elBadge.append(suffix);
  }
  return elBadge;
}
